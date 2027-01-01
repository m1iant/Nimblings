import { diagnoseViteFixtureClose } from "../../../e2e/viteFixtureClose";
import { testTime } from "../../../common/testTime";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { basename, join, resolve } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../../../e2e/browserTest";
import react from "@vitejs/plugin-react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import type { ConversationPageDTO } from "../../../../../server/conversations/conversationContracts";
import { sessionStopAttention } from "../../../../../server/sessions/sessionStopAttention";
import type { SessionStopPreviewDTO } from "../../../../../server/sessions/sessionStopRouteContracts";
import type { FlowRunSummaryDTO } from "../../../../../server/flowRuns/flowRunPageContracts";
import {
	currentFlowVisits,
	latestAINodeResult,
} from "../../../builders/flowRunSummary";
import type {
	FlowRunNodeAttemptSymbol,
} from "../../../../../server/flowRuns/flowRunPresentationContracts";
import type {
	FlowRunPageDTO,
	NodeRunSummaryDTO,
} from "../../../../../server/flowRuns/flowRunPageContracts";
import type {
	GraphPreviewDTO,
} from "../../../../../server/graphs/graphPreviewRouteContracts";
import type {
	GraphVersionPageDTO,
} from "../../../../../server/graphs/graphVersionPageContracts";
import type {
	OperationDetailDTO,
	OperationDTO,
	OperationPathSummaryDTO,
	ShellLiveOutputSnapshotDTO,
	ToolInvocationJsonSummaryDTO,
} from "../../../../../server/operations/operationRouteContracts";
import type {
	OperationRuntimeRefDTO,
} from "../../../../../server/http/routeSharedContracts";
import type {
	SessionListItemDTO,
	SessionPageDTO,
} from "../../../../../server/sessions/sessionRouteContracts";
import type { AppServerHttpMutationRouteFacades } from "../../../../../server/http/mutationRouter";
import type {
	AppServerReadRouteFacades,
	AppServerReadRouteResponse,
} from "../../../../../server/http/readRouter";
import {
	type AppServerNodeHttpListener,
	listenAppServerNodeHttpServer,
} from "../../../../../server/http/nodeListener";
import {
	createInMemoryServerPushBus,
	type ServerPushBus,
} from "../../../../../server/live/serverPushBus";
import { createTargetUpdatedPush } from "../../../../../server/live/pushEvents";
import type { RuntimeRef } from "../../../../../core";
import { compileGraph, type DraftGraph } from "../../../../../graph";
import { createTeammateRegistry } from "../../../../../config";
import { appServerForwardPlugin } from "../../../../../launcher/appServerForward";
import type {
	GraphCanvasDTO,
	GraphVisualNodeDTO,
} from "../../../../../graphCanvas";
import {
	applyQueuedCommand,
	closeSessionDb,
	completeToolInvocation,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	ensureCaptainActorConversation,
	openSessionDb,
	publishNodeResult,
	markFlowRunRunning,
	startNodeRun,
	startTurn,
	startToolInvocation,
	submitCommand,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../fixtures/storage/flowRunTerminalFixture";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import {
	appendE2eRuntimeEvidence,
	captureE2eBrowserCoverage,
	e2eCoverageVitePlugins,
	e2eCoverageViteServerOptions,
	writeE2eProcessCoverage,
} from "../../../coverage/e2eCoverage.support";
import { buildFreshConversationPageFixture } from "./conversationPageFixture";


export function isAddressInfo(value: unknown): value is AddressInfo {
	return typeof value === "object" && value !== null && "port" in value;
}

export function isNormalizedResizeObserverMessage(message: string): boolean {
	return (
		message === "ResizeObserver loop limit exceeded" ||
		message === "ResizeObserver loop completed with undelivered notifications."
	);
}

export function expectResourceConsoleErrors(
	page: Page,
	status: number,
	count: number,
) {
	expectBrowserConsoleErrors(
		page,
		Array.from(
			{ length: count },
			() =>
				`Failed to load resource: the server responded with a status of ${status} (${status === 404 ? "Not Found" : "Service Unavailable"})`,
		),
	);
}

export function expectBrowserConsoleErrors(
	page: Page,
	messages: readonly string[],
) {
	const diagnostics = browserDiagnosticsByPage.get(page);
	if (!diagnostics)
		throw new Error("Browser diagnostics were not initialized.");
	diagnostics.expectedConsoleErrors = [...messages];
}

export function publishTargetUpdated() {
	const pushSequence = nextPushSequence();
	serverPushBus?.publish(
		createTargetUpdatedPush({
			sessionId: SESSION_ID,
			serverMessageId: `webui_e2e_push_${pushSequence}`,
			sentAt: NOW,
			latestEventSeq: 4 + pushSequence,
			affectedTargets: [{ kind: "session", session_id: SESSION_ID }],
			readModelHints: [
				{ kind: "session_page", session_id: SESSION_ID },
				{ kind: "element_tree", session_id: SESSION_ID },
			],
		}),
	);
}

export function publishCaptainConversationUpdated(conversationId = CAPTAIN_CONVERSATION_ID) {
	const pushSequence = nextPushSequence();
	serverPushBus?.publish(
		createTargetUpdatedPush({
			sessionId: SESSION_ID,
			serverMessageId: `webui_e2e_captain_conversation_push_${pushSequence}`,
			sentAt: NOW,
			latestEventSeq: 4 + pushSequence,
			affectedTargets: [
				{
					kind: "conversation",
					session_id: SESSION_ID,
					conversation_id: conversationId,
				},
			],
			readModelHints: [
				{
					kind: "conversation_page",
					session_id: SESSION_ID,
					conversation_id: conversationId,
				},
			],
		}),
	);
}

export function publishFlowTimelineUpdated() {
	const pushSequence = nextPushSequence();
	serverPushBus?.publish(
		createTargetUpdatedPush({
			sessionId: SESSION_ID,
			serverMessageId: `webui_e2e_flow_push_${pushSequence}`,
			sentAt: NOW,
			latestEventSeq: 4 + pushSequence,
			affectedTargets: [
				{ kind: "flow_run", session_id: SESSION_ID, flow_run_id: FLOW_RUN_ID },
			],
			readModelHints: [
				{
					kind: "flow_run_page",
					session_id: SESSION_ID,
					flow_run_id: FLOW_RUN_ID,
				},
				{
					kind: "flow_run_timeline",
					session_id: SESSION_ID,
					flow_run_id: FLOW_RUN_ID,
				},
			],
		}),
	);
}

export function publishInputRequestUpdated() {
	const pushSequence = nextPushSequence();
	serverPushBus?.publish(
		createTargetUpdatedPush({
			sessionId: SESSION_ID,
			serverMessageId: `webui_e2e_input_push_${pushSequence}`,
			sentAt: NOW,
			latestEventSeq: 4 + pushSequence,
			affectedTargets: [
				{
					kind: "conversation",
					session_id: SESSION_ID,
					conversation_id: CAPTAIN_CONVERSATION_ID,
				},
				{ kind: "flow_run", session_id: SESSION_ID, flow_run_id: FLOW_RUN_ID },
			],
			readModelHints: [
				{
					kind: "conversation_page",
					session_id: SESSION_ID,
					conversation_id: CAPTAIN_CONVERSATION_ID,
				},
				{
					kind: "flow_run_page",
					session_id: SESSION_ID,
					flow_run_id: FLOW_RUN_ID,
				},
			],
		}),
	);
}

export function bottomScrollDistance(scroller: Locator): Promise<number> {
	return scroller.evaluate(
		(element) =>
			element.scrollHeight - element.scrollTop - element.clientHeight,
	);
}

export async function writeDomSnapshot(
	page: {
		locator: (selector: string) => { innerHTML: () => Promise<string> };
	},
	fileName: string,
) {
	await writeFile(
		join(EVIDENCE_DIR, "dom-snapshots", fileName),
		await page.locator("#root").innerHTML(),
	);
}

export async function writeGraphMetrics(page: {
	evaluate: <T>(callback: () => T) => Promise<T>;
}) {
	const readMetrics = () =>
		page.evaluate(() => {
			const graph = document.querySelector("[data-testid='graph-canvas']");
			const nodes = Array.from(document.querySelectorAll(".graph-node")).map(
				(node) => {
					const rect = node.getBoundingClientRect();
					return {
						text: (node.textContent ?? "").replace(/\s+/g, " ").trim(),
						x: rect.x,
						y: rect.y,
						width: rect.width,
						height: rect.height,
					};
				},
			);
			const edges = Array.from(
				document.querySelectorAll(".react-flow__edge"),
			).map((edge) => {
				const rect = edge.getBoundingClientRect();
				return {
					x: rect.x,
					y: rect.y,
					width: rect.width,
					height: rect.height,
				};
			});
			const overlaps: string[] = [];
			for (let left = 0; left < nodes.length; left += 1) {
				for (let right = left + 1; right < nodes.length; right += 1) {
					const a = nodes[left];
					const b = nodes[right];
					const xOverlap = Math.max(
						0,
						Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
					);
					const yOverlap = Math.max(
						0,
						Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
					);
					if (xOverlap > 1 && yOverlap > 1) {
						overlaps.push(`${a.text} overlaps ${b.text}`);
					}
				}
			}
			return {
				graph_visible: Boolean(graph),
				node_count: nodes.length,
				edge_count: edges.length,
				selected_guard:
					document.querySelector(".graph-inspector h3")?.textContent ?? "",
				dom_nonblank: nodes.length > 0 && edges.length > 0,
				canvas_pixel_check:
					"not_applicable_react_flow_dom_renderer; graph-area screenshot saved",
				node_overlap_count: overlaps.length,
				node_overlaps: overlaps,
				nodes,
				edges,
			};
		});
	let metrics = await readMetrics();
	await expect
		.poll(
			async () => {
				metrics = await readMetrics();
				return metrics.dom_nonblank;
			},
			{
				timeout: testTime(5_000),
				message: "Graph nodes and routed edges should settle in the DOM.",
			},
		)
		.toBe(true);
	expect(metrics.graph_visible).toBe(true);
	expect(metrics.dom_nonblank).toBe(true);
	expect(metrics.node_count).toBeGreaterThan(0);
	expect(metrics.edge_count).toBeGreaterThan(0);
	expect(metrics.node_overlap_count).toBe(0);
	await writeFile(
		join(EVIDENCE_DIR, "graph-metrics.json"),
		JSON.stringify(metrics, null, 2),
	);
}

export async function resetArtifactDirs() {
	for (const name of ["screenshots", "dom-snapshots"]) {
		const directory = join(EVIDENCE_DIR, name);
		await mkdir(directory, { recursive: true });
	}
}

export async function startViteProxy(appServerUrl: string, scope: "session" | "workspace" = "session",
 observeRequest?: (event: { kind: "request" | "response" | "closed"; url: string; status?: number }) => void): Promise<{
	server: ViteDevServer;
	baseUrl: string;
	requestedPort: number;
	strictPort: boolean;
}> {
	const coveragePort = await e2eCoverageViteServerOptions();
	// Vite treats port 0 as its default 5173. Reserve an explicit ephemeral
	// port so simultaneous task-owned harnesses cannot share that default.
	const port =
		coveragePort.port ||
		(await new Promise<number>((resolvePort, reject) => {
			const reservation = createServer();
			reservation.once("error", reject);
			reservation.listen(0, "127.0.0.1", () => {
				const address = reservation.address();
				if (!isAddressInfo(address))
					return reservation.close(() =>
						reject(new Error("No reserved Vite port.")),
					);
				reservation.close((error) =>
					error ? reject(error) : resolvePort(address.port),
				);
			});
		}));
	const server = await createViteServer({
		configFile: false,
		root: process.cwd(),
		optimizeDeps: { entries: ["src/webUI/main.tsx", "src/test/support/fixtures/webUI/session-refresh-navigation.html"] },
		// Concurrent servers must not replace each other's dependency optimizer metadata.
		cacheDir: join(EVIDENCE_DIR, `vite-cache-${process.pid}-${port}`),
		plugins: [
			{
				name: "nimblings-webui-test-entry",
				configureServer(viteServer) {
     if (observeRequest) viteServer.middlewares.use((request, response, next) => {
      const url = request.url ?? "/";
      observeRequest({ kind: "request", url });
      response.once("finish", () => observeRequest({ kind: "response", url, status: response.statusCode }));
      response.once("close", () => { if (!response.writableFinished) observeRequest({ kind: "closed", url }); });
      next();
     });
					viteServer.middlewares.use(async (request, response, next) => {
						const path = request.url?.split("?")[0];
						if (path !== "/" && path !== "/ui") {
							next();
							return;
						}
						response.statusCode = 200;
						response.setHeader("Content-Type", "text/html; charset=utf-8");
						response.setHeader("Cache-Control", "no-store");
						try {
							const html = await viteServer.transformIndexHtml(
								request.url ?? "/ui",
								NIMBLINGS_WEBUI_TEST_HTML,
							);
							response.end(html);
						} catch (error) {
							next(error);
						}
					});
				},
			},
			react(),
			appServerForwardPlugin({ target: appServerUrl,
				prefixes: scope === "workspace" ? ["/workspace", "/settings", "/sessions", "/auth"] : ["/sessions", "/auth"],
				keepHost: scope === "workspace" ? ["/workspace", "/settings", "/sessions", "/auth"] : ["/sessions", "/auth"],
			}),
			...e2eCoverageVitePlugins(),
		],
		server: {
			hmr: false,
			host: "127.0.0.1",
			port,
			strictPort: true,
			watch: {
				ignored: ["**/artifacts/**"],
			},
		},
	});
	diagnoseViteFixtureClose(server, "webui-harness");
	await server.listen();
	const address = server.httpServer?.address();
	if (!isAddressInfo(address)) {
		await server.close();
		throw new Error("Vite server did not bind.");
	}
	return {
		server,
		baseUrl: `http://127.0.0.1:${address.port}`,
		requestedPort: port,
		strictPort: true,
	};
}

export function teammateListPage(sessionId: string) {
	return {
		status: "ok",
		session_id: sessionId,
		teammates: [...fixtureState.teammates.values()].map(teammateSummary),
	};
}

export function teammateSummary(teammate: TeammateFixture) {
	return {
		schema_version: 1,
		teammate_id: teammate.teammate_id,
		name: teammate.name,
		description: teammate.description,
		definition_hash: teammate.definition_hash,
		project_relative_path: `.nimblings/teammates/${teammate.teammate_id}.json`,
		model: "inherit",
		max_turns: teammate.max_turns,
		tags: teammate.tags,
		ui: teammate.ui,
	};
}

export function teammateDetail(teammate: TeammateFixture) {
	return {
		...teammateSummary(teammate),
		prompt: teammate.prompt,
		participation: {
			actor_count: 0,
			conversation_count: 0,
			open_conversation_count: 0,
			turn_count: 0,
			active_turn_count: 0,
		},
	};
}

export function teammateCommandResult(
	commandIdValue: string,
	commandType: string,
	sessionId: string,
	teammateId: string,
) {
	return {
		status: "completed",
		command_id: commandIdValue,
		command_type: commandType,
		result_ref: {
			kind: "teammate",
			session_id: sessionId,
			teammate_id: teammateId,
		},
		read_model_hint: {
			kind:
				commandType === "teammate.create" || commandType === "teammate.delete"
					? "teammate_list"
					: "teammate_detail",
			session_id: sessionId,
			...(commandType === "teammate.update"
				? { teammate_id: teammateId }
				: {}),
		},
	};
}

export function stringList(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

export function flowControlCommandResult(
	commandId: string,
	commandType: string,
	flowRunId: string,
) {
	return {
		status: "completed",
		command_id: commandId,
		command_type: commandType,
		result_ref: {
			kind: "flow_run",
			session_id: SESSION_ID,
			flow_run_id: flowRunId,
		},
		read_model_hint: {
			kind: "flow_run_page",
			session_id: SESSION_ID,
			flow_run_id: flowRunId,
		},
	};
}

export function recordCommand(
	commandType: string,
	params: Record<string, string>,
	body: unknown,
) {
	fixtureState.commandInvocations.push({
		commandType,
		clientCommandId: commandId(body),
		params: { ...params },
		payload: { ...commandPayload(body) },
	});
}

export function commandId(body: unknown): string {
	return body && typeof body === "object" && "client_command_id" in body
		? String(
				(body as { client_command_id?: unknown }).client_command_id ??
					"client_command_fixture",
			)
		: "client_command_fixture";
}

export function commandPayload(body: unknown): Record<string, unknown> {
	if (!body || typeof body !== "object" || !("payload" in body)) return {};
	const payload = (body as { payload?: unknown }).payload;
	return payload && typeof payload === "object"
		? (payload as Record<string, unknown>)
		: {};
}

export function fileChangeToolId(operationId: string) {
	if (operationId === FILE_WRITE_OPERATION_ID) return "tool:file.write";
	if (operationId === FILE_UPDATE_OPERATION_ID) return "tool:file.update";
	throw new Error(`Unknown file change fixture operation: ${operationId}`);
}

export function pageRef(
	elementId: string,
	pageKind: string,
	targetRef: unknown,
) {
	return {
		element_id: elementId,
		page_kind: pageKind,
		target_ref: targetRef,
	};
}

export function preview(text: string, maxChars = 240) {
	return {
		text: text.slice(0, maxChars),
		truncated: text.length > maxChars,
		omitted_chars: Math.max(0, text.length - maxChars),
		max_chars: maxChars,
	};
}

export function actorRef(actorId: string): RuntimeRef {
	return { kind: "actor", session_id: SESSION_ID, actor_id: actorId };
}

export function conversationRef(conversationId: string) {
	return {
		kind: "conversation" as const,
		session_id: SESSION_ID,
		conversation_id: conversationId,
	};
}

export function messageRef(messageId: string): RuntimeRef {
	return { kind: "message", session_id: SESSION_ID, message_id: messageId };
}

export function graphRef(): Extract<
	OperationRuntimeRefDTO,
	{ kind: "graph_version" }
> {
	return {
		kind: "graph_version" as const,
		session_id: SESSION_ID,
		graph_version_id: GRAPH_VERSION_ID,
	};
}

export function previewRef(): RuntimeRef {
	return {
		kind: "graph_preview",
		session_id: SESSION_ID,
		graph_id: GRAPH_ID,
		graph_preview_id: GRAPH_PREVIEW_ID,
	};
}

export function graphIdentityRef(graphId = GRAPH_ID): RuntimeRef {
	return { kind: "graph", session_id: SESSION_ID, graph_id: graphId };
}

export function secondPreviewRef(): RuntimeRef {
	return {
		kind: "graph_preview",
		session_id: SESSION_ID,
		graph_id: SECOND_GRAPH_ID,
		graph_preview_id: SECOND_GRAPH_PREVIEW_ID,
	};
}

export function flowRef(): Extract<
	OperationRuntimeRefDTO,
	{ kind: "flow_run" }
> {
	return {
		kind: "flow_run" as const,
		session_id: SESSION_ID,
		flow_run_id: FLOW_RUN_ID,
	};
}

export function graphNodeRef(graphNodeId: string): RuntimeRef {
	return {
		kind: "graph_node",
		session_id: SESSION_ID,
		graph_version_id: GRAPH_VERSION_ID,
		graph_node_id: graphNodeId,
	};
}

export function operationRef(): Extract<
	OperationRuntimeRefDTO,
	{ kind: "operation" }
> {
	return operationRefFor(SHELL_OPERATION_ID);
}

export function operationRefFor(
	operationId: string,
): Extract<OperationRuntimeRefDTO, { kind: "operation" }> {
	return {
		kind: "operation",
		session_id: SESSION_ID,
		operation_id: operationId,
	};
}

export function nodeRunRef(
	nodeRunId: string,
): Extract<OperationRuntimeRefDTO, { kind: "node_run" }> {
	return {
		kind: "node_run",
		session_id: SESSION_ID,
		flow_run_id: FLOW_RUN_ID,
		node_run_id: nodeRunId,
	};
}

export function graphNode(
	view: "draft_graph_preview" | "graph_version" | "flow_run",
	graphNodeId: string,
	label: string,
	nodeKind: GraphVisualNodeDTO["node_kind"],
	shape: GraphVisualNodeDTO["shape"],
	badges: NonNullable<GraphVisualNodeDTO["badges"]>,
	guards: NonNullable<GraphVisualNodeDTO["guards"]> = [],
): GraphVisualNodeDTO {
	return {
		graph_node_id: graphNodeId,
		node_kind: nodeKind,
		label,
		purpose:
			nodeKind === "AINode"
				? "Plan the implementation and produce a concrete handoff."
				: nodeKind === "ToolNode"
					? "Run the configured shell readiness check."
					: undefined,
		guards:
			fixtureState.inspectorAudit && graphNodeId === "plan_graph"
				? [
						{ port: "in", checker_kinds: ["not_null"] },
						{ port: "out", checker_kinds: ["typescript_guard"] },
					]
				: guards.length
					? guards
					: undefined,
		...(nodeKind === "AINode"
			? {
					config_preview: {
						label: "Initial task",
						text: fixtureInitialPrompt().slice(0, 4000),
						language: "text",
						truncated: fixtureInitialPrompt().length > 4000,
					},
				}
			: {}),
		shape,
		target_ref: graphNodeRef(graphNodeId),
		scope_refs: [graphRef()],
		badges,
		markers:
			view === "flow_run" && graphNodeId === "run_shell"
				? [{ kind: "current", label: "running" }]
				: [],
		runtime:
			view === "flow_run" && graphNodeId === "plan_graph"
				? {
						node_run_id: AI_NODE_RUN_ID,
						status: fixtureState.aiNodeStatus,
						execution_state: "ran",
						current: false,
						waiting_kind:
							fixtureState.aiNodeStatus === "waiting_interaction"
								? "interaction"
								: "agent",
					}
				: view === "flow_run" && graphNodeId === "run_shell"
					? {
							node_run_id: "node_run_shell",
							status: "running",
							execution_state: "ran",
							current: true,
							active_operation_refs: [operationRef()],
						}
					: view === "flow_run" && graphNodeId === "finish"
						? {
								node_run_id: OUTPUT_NODE_RUN_ID,
								status: "succeeded",
								execution_state: "ran",
								current: false,
							}
						: undefined,
	};
}

export function shellOperation(): OperationDTO {
	return operationFixture({
		operationId: SHELL_OPERATION_ID,
		operationKind: "shell",
		operationStatus: "running",
		title: "Shell readiness check",
		summary: "bun run status",
		createdAt: "2026-06-02T04:00:02.000Z",
		startedAt: "2026-06-02T04:00:02.000Z",
		updatedAt: "2026-06-02T04:00:03.000Z",
	});
}

export function fileChangeOperations() {
	return [
		fileChangeOperation(FILE_WRITE_OPERATION_ID),
		fileChangeOperation(FILE_UPDATE_OPERATION_ID),
	];
}

export function searchGrepOperation(): OperationDTO {
	return operationFixture({
		operationId: SEARCH_GREP_OPERATION_ID,
		operationKind: "tool",
		toolId: "tool:search.grep",
		operationStatus: "finished",
		outcome: "success",
		title: "Search Grep",
		summary: "Found 3 matches in 2 project files.",
		compactTarget: "ctx.inputs",
		createdAt: "2026-06-02T04:00:13.000Z",
		startedAt: "2026-06-02T04:00:13.000Z",
		updatedAt: "2026-06-02T04:00:14.834Z",
		terminalAt: "2026-06-02T04:00:14.834Z",
	});
}

export function introspectionOperation(): OperationDTO {
	return operationFixture({
		operationId: INTROSPECTION_OPERATION_ID,
		operationKind: "tool",
		toolId: "tool:introspection.query",
		operationStatus: "finished",
		outcome: "success",
		title: "Introspection query",
		summary: "Introspection query completed successfully.",
		compactTarget: "Tool invocations · selected FlowRun",
		createdAt: "2026-06-02T04:00:13.000Z",
		startedAt: "2026-06-02T04:00:13.000Z",
		updatedAt: "2026-06-02T04:00:13.500Z",
		terminalAt: "2026-06-02T04:00:13.500Z",
	});
}

// A fixture-only custom tool exercises the generic failure renderer. Product Graph
// tools have their own navigation and disclosure contracts.
export function failedGenericToolOperation(): OperationDTO {
	return operationFixture({
		operationId: GENERIC_FAILURE_OPERATION_ID,
		operationKind: "tool",
		toolId: "tool:fixture.validate_graph",
		operationStatus: "finished",
		outcome: "failure",
		title: "Graph validation fixture",
		summary: "Graph validation failed.",
		compactTarget: "Typed workflow",
		createdAt: "2026-06-02T04:00:15.000Z",
		startedAt: "2026-06-02T04:00:15.000Z",
		updatedAt: "2026-06-02T04:00:15.250Z",
		terminalAt: "2026-06-02T04:00:15.250Z",
	});
}

export function modelOperation(): OperationDTO {
	return operationFixture({
		operationId: "operation_model_pending",
		operationKind: "model",
		operationStatus: "running",
		title: "fixture-provider / fixture-model",
		summary: "Model call running.",
		createdAt: "2026-06-02T04:00:08.000Z",
		startedAt: "2026-06-02T04:00:08.000Z",
		updatedAt: "2026-06-02T04:00:08.000Z",
	});
}

function operationFixture(input: {
	operationId: string;
	operationKind: "model" | "tool" | "typescript" | "shell";
	toolId?: string;
	operationStatus: string;
	outcome?: string;
	title: string;
	summary: string;
	compactTarget?: string;
	createdAt: string;
	startedAt?: string;
	updatedAt: string;
	terminalAt?: string;
}): OperationDTO {
	return {
		view_boundary: { kind: "current_latest" },
		operation_id: input.operationId,
		operation_kind: input.operationKind,
		...(input.toolId ? { tool_id: input.toolId } : {}),
		operation_status: input.operationStatus,
		...(input.outcome ? { outcome: input.outcome } : {}),
		title: input.title,
		summary: input.summary,
		...(input.compactTarget ? { compact_target: input.compactTarget } : {}),
		target_ref: operationRefFor(input.operationId),
		provenance_refs: [flowRef(), nodeRunRef(AI_NODE_RUN_ID)],
		created_at: input.createdAt,
		...(input.startedAt ? { started_at: input.startedAt } : {}),
		updated_at: input.updatedAt,
		...(input.terminalAt ? { terminal_at: input.terminalAt } : {}),
	};
}

export function pendingModelCall() {
	return {
		model_call_id: fixtureState.pendingModelCallId,
		operation_id: `operation_${fixtureState.pendingModelCallId}`,
		provider_id: "fixture-provider",
		model_id: "fixture-model",
		operation_status: "running",
		request_ref: "content_model_request",
		has_provider_request_ref: false,
		has_provider_response_ref: false,
		operation_ref: operationRefFor(
			`operation_${fixtureState.pendingModelCallId}`,
		),
		node_run_ref: nodeRunRef(AI_NODE_RUN_ID),
		graph_node_id: "plan_graph",
		related_refs: [flowRef(), nodeRunRef(AI_NODE_RUN_ID)],
		read_model_hints: [],
		created_at: "2026-06-02T04:00:08.000Z",
		updated_at: "2026-06-02T04:00:08.000Z",
		created_event_seq: 8,
		last_event_seq: 8,
	};
}

export function fileChangeOperation(operationId: string): OperationDTO {
	const title = operationId === FILE_WRITE_OPERATION_ID ? "Write file" : "Update file";
	const eventSeq = operationId === FILE_WRITE_OPERATION_ID ? 10 : 11;
	return operationFixture({
		operationId,
		operationKind: "tool",
		toolId: fileChangeToolId(operationId),
		operationStatus: "finished",
		outcome: "success",
		title,
		summary: `${title} completed.`,
		createdAt: `2026-06-02T04:00:${eventSeq}.000Z`,
		startedAt: `2026-06-02T04:00:${eventSeq}.000Z`,
		updatedAt: `2026-06-02T04:00:${eventSeq}.500Z`,
		terminalAt: `2026-06-02T04:00:${eventSeq}.500Z`,
	});
}

export function captainConversation() {
	const messages: unknown[] = [
		{
			message_id: "message_user",
			kind: "user",
			author_kind: "user",
			content_preview: preview("Captain request accepted"),
			target_ref: messageRef("message_user"),
			related_refs: [],
			read_model_hints: [],
			created_at: "2026-06-02T04:00:01.000Z",
			updated_at: "2026-06-02T04:00:01.000Z",
			last_event_seq: 1,
		},
		{
			message_id: "message_assistant",
			kind: "assistant",
			author_kind: "assistant",
			content_preview: preview("Generated Graph"),
			target_ref: messageRef("message_assistant"),
			related_refs: [graphRef()],
			read_model_hints: [],
			created_at: "2026-06-02T04:00:02.000Z",
			updated_at: "2026-06-02T04:00:02.000Z",
			last_event_seq: 2,
		},
	];
	if (fixtureState.captainPromptSubmitted) {
		messages.push({
			message_id: "message_captain_command",
			kind: "user",
			author_kind: "user",
			content_preview: preview(
				"Build a replayable Java HTTP server repair graph.",
			),
			target_ref: messageRef("message_captain_command"),
			related_refs: [previewRef()],
			read_model_hints: [],
			created_at: "2026-06-02T04:00:04.000Z",
			updated_at: "2026-06-02T04:00:04.000Z",
			last_event_seq: 4,
		});
		messages.push({
			message_id: "message_captain_assistant",
			kind: "assistant_output",
			author_kind: "assistant",
			content_preview: preview(
				"I prepared a replayable Java HTTP server workflow for review.",
			),
			target_ref: messageRef("message_captain_assistant"),
			related_refs: [previewRef()],
			read_model_hints: [],
			created_at: "2026-06-02T04:00:05.000Z",
			updated_at: "2026-06-02T04:00:05.000Z",
			last_event_seq: 5,
		});
	}
	if (fixtureState.captainQueueNeedsRecovery) {
		messages.push(
			captainQueueMessage("message_captain_queue_2", "Second queued prompt", 10, {
				queue_status: "queued",
				queue_position: 0,
			}),
			captainQueueMessage("message_captain_queue_3", "Third queued prompt", 11, {
				queue_status: "queued",
				queue_position: 1,
			}),
		);
	}
	const page = conversation(
		CAPTAIN_CONVERSATION_ID,
		"Captain conversation",
		messages,
		{
			...(fixtureState.captainQueueNeedsRecovery
				? { retryableInterruptedTurnId: "turn_captain_recovery_interrupted" }
				: {}),
			pendingInputRequests: [],
		},
	);
	if (fixtureState.captainQueueNeedsRecovery) {
		page.pending_resume = {
			source_turn_id: "turn_captain_recovery_interrupted", retryable_event_seq: 100,
			epoch_id: "epoch_captain_before_reopen", exit_kind: "lost", had_work: true,
			boundary_kind: "model", can_resume: true, can_abandon: true, blockers: [],
		};
	}
	if (fixtureState.captainPromptSubmitted) {
		const authoredTurn = page.recent_turns.find((turn) =>
			turn.items.some((item) => item.item_id === "message_captain_assistant"),
		);
		if (!authoredTurn)
			throw new Error("Captain authored Turn fixture is missing.");
		const assistant = authoredTurn.items.find(
			(item) => item.item_id === "message_captain_assistant",
		);
		if (!assistant)
			throw new Error("Captain authored response fixture is missing.");
		assistant.item_ordinal = 6;
		authoredTurn.items.unshift(...captainGraphToolItems(authoredTurn.turn_id));
	}
	if (fixtureState.captainMovableCall) {
		const turn = page.recent_turns.at(-1);
		if (!turn) throw new Error("Captain Turn fixture is missing.");
		turn.items.push(captainMovableCallItem(turn.turn_id, fixtureState.captainMovableCall));
	}
	return page;
}

export const MOVABLE_CALL_ID = "tool_invocation_captain_movable";

/** One Captain tool call row for the "Move to background" cases: a running foreground shell or graph.run, or one already moved. */
function captainMovableCallItem(
	producerTurnId: string,
	kind: NonNullable<typeof fixtureState.captainMovableCall>,
): ConversationPageDTO["recent_turns"][number]["items"][number] {
	const moved = kind === "moved_shell";
	const flowRun = kind === "graph_run";
	const toolId = flowRun ? "tool:graph.run" : "tool:shell.exec";
	const operation = operationFixture({
		operationId: MOVABLE_CALL_ID,
		operationKind: "tool",
		toolId,
		operationStatus: moved ? "finished" : "running",
		...(moved ? { outcome: "success" } : {}),
		title: flowRun ? "FlowRun" : "Shell",
		summary: flowRun ? "FlowRun" : "sleep 100",
		compactTarget: flowRun ? undefined : "sleep 100",
		createdAt: "2026-06-02T04:00:06.000Z",
		startedAt: "2026-06-02T04:00:06.000Z",
		updatedAt: "2026-06-02T04:00:07.000Z",
		...(moved ? { terminalAt: "2026-06-02T04:00:07.000Z" } : {}),
	});
	const background = kind === "teammate_shell" ? undefined
		: moved ? { can_move: false, moved_at: "2026-06-02T04:00:07.000Z" } : { can_move: true };
	return {
		item_id: "item_captain_movable_call",
		conversation_id: CAPTAIN_CONVERSATION_ID,
		item_ordinal: 20,
		item_kind: "tool_call",
		producer_turn_id: producerTurnId,
		body: { kind: "none" },
		artifact_refs: [],
		tool: {
			tool_invocation_id: MOVABLE_CALL_ID,
			tool_id: toolId,
			operation_status: moved ? "finished" : "running",
			...(moved ? { outcome: "success" } : {}),
			...(background ? { background } : {}),
			operation,
			operation_ref: operationRefFor(MOVABLE_CALL_ID),
		},
		created_at: "2026-06-02T04:00:06.000Z",
	};
}

function captainGraphToolItems(
	producerTurnId: string,
): ConversationPageDTO["recent_turns"][number]["items"] {
	const tool = {
		tool_invocation_id: "tool_invocation_captain_graph_create",
		tool_id: "tool:graph.create",
		operation_status: "finished" as const,
		outcome: "success",
		terminal_at: "2026-06-02T04:00:05.000Z",
		operation_ref: {
			kind: "operation" as const,
			session_id: SESSION_ID,
			operation_id: "tool_invocation_captain_graph_create",
		},
	};
	return [
		{
			item_id: "item_captain_graph_create_call",
			conversation_id: CAPTAIN_CONVERSATION_ID,
			item_ordinal: 4,
			item_kind: "tool_call",
			producer_turn_id: producerTurnId,
			body: {
				kind: "json",
				preview: JSON.stringify({ name: GRAPH_NAME }),
				truncated: false,
				omitted_chars: 0,
				max_chars: 1_024,
			},
			artifact_refs: [],
			tool,
			created_at: "2026-06-02T04:00:04.500Z",
		},
		{
			item_id: "item_captain_graph_create_result",
			conversation_id: CAPTAIN_CONVERSATION_ID,
			item_ordinal: 5,
			item_kind: "tool_result",
			producer_turn_id: producerTurnId,
			body: {
				kind: "json",
				preview: JSON.stringify({
					graph_id: GRAPH_ID,
					graph_snapshot_id: GRAPH_VERSION_ID,
					revision_ordinal: 1,
				}),
				truncated: false,
				omitted_chars: 0,
				max_chars: 1_024,
			},
			artifact_refs: [],
			tool,
			created_at: "2026-06-02T04:00:05.000Z",
		},
	];
}

function captainQueueMessage(
	messageId: string,
	text: string,
	eventSeq: number,
	queue: { queue_status: "running" | "queued"; queue_position?: number },
) {
	return {
		message_id: messageId,
		kind: "user_input",
		author_kind: "user",
		...queue,
		content_preview: preview(text),
		target_ref: messageRef(messageId),
		related_refs: [],
		read_model_hints: [],
		created_at: `2026-06-02T04:00:${eventSeq}.000Z`,
		updated_at: `2026-06-02T04:00:${eventSeq}.000Z`,
		created_event_seq: eventSeq,
		last_event_seq: eventSeq,
	};
}

export function agentConversation() {
	const page = conversation(
		AGENT_CONVERSATION_ID,
		"Research agent conversation",
		[
			{
				message_id: "message_agent",
				kind: "assistant",
				author_kind: "assistant",
				content_preview: preview(
					fixtureState.showAiConversationRuntime
						? AI_NODE_LONG_REPLY
						: "Agent is waiting for the FlowRun result",
					fixtureState.showAiConversationRuntime
						? AI_NODE_LONG_REPLY.length
						: undefined,
				),
				target_ref: messageRef("message_agent"),
				related_refs: [flowRef()],
				read_model_hints: [],
				created_at: "2026-06-02T04:00:03.000Z",
				updated_at: "2026-06-02T04:00:03.000Z",
				last_event_seq: 3,
				node_run_id: AI_NODE_RUN_ID,
				graph_node_id: "plan_graph",
			},
			...(fixtureState.showAiConversationRuntime
				? aiNodeGuidanceQueueMessages()
				: []),
		],
		{
			pendingInputRequests:
				fixtureState.showAiConversationRuntime &&
				fixtureState.inputAnswerText === undefined
					? [aiInputRequestFixture()]
					: [],
		},
	);
	// The node room the AINode's agent is in, as the AppServer reads it from the node's state.
	const roomState = aiNodeRoomState();
	if (roomState) page.room = {
		flow_run_id: FLOW_RUN_ID, node_run_id: AI_NODE_RUN_ID, graph_node_id: "plan_graph", node_label: "Plan graph",
		graph_id: GRAPH_ID, graph_version_id: GRAPH_VERSION_ID, state: roomState,
	};
	if (fixtureState.showAiConversationRuntime) {
		const responseTurn = page.recent_turns.find((turn) =>
			turn.items.some((item) => item.item_id === "message_agent"),
		);
		if (!responseTurn) {
			throw new Error("AINode fixture is missing its response Turn.");
		}
		const response = responseTurn.items.find(
			(item) => item.item_id === "message_agent",
		);
		if (!response) {
			throw new Error("AINode fixture is missing its assistant response.");
		}
		const toolItems = aiConversationToolItems(responseTurn.turn_id);
		response.item_ordinal = toolItems.length + 2;
		responseTurn.items.unshift(...toolItems);
		responseTurn.dependencies.push(
			...aiConversationToolOperations().map((operation) => ({
				kind: "tool_operation" as const,
				tool_invocation_id: operation.operation_id,
				tool_id: operation.tool_id ?? "tool:unknown",
				operation_status: "finished" as const,
				...(operation.outcome ? { outcome: operation.outcome } : {}),
			})),
		);
		const activeTurn = page.recent_turns.findLast(
			(turn) => turn.status === "running",
		);
		if (!activeTurn) {
			throw new Error("AINode fixture is missing its running Turn.");
		}
		activeTurn.active_model_call_id = fixtureState.pendingModelCallId;
	}
	return page;
}

function aiNodeRoomState(): NonNullable<ConversationPageDTO["room"]>["state"] | undefined {
	if (fixtureState.aiNodeConversationMode !== "open" || ["succeeded", "failed", "cancelled", "interrupted"].includes(fixtureState.flowStatus)) return undefined;
	switch (fixtureState.aiNodeStatus) {
		case "waiting_input": return "questionnaire";
		case "waiting_interaction": return "waiting_reply";
		case "running": case "waiting_agent": case "waiting_tool": case "paused": case "pausing": return "working";
		default: return undefined;
	}
}

function aiConversationToolOperations(): OperationDTO[] {
	return [
		...fileChangeOperations(),
		searchGrepOperation(),
		introspectionOperation(),
		failedGenericToolOperation(),
	];
}

function aiConversationToolItems(
	producerTurnId: string,
): ConversationPageDTO["recent_turns"][number]["items"] {
	return aiConversationToolOperations().flatMap((operation, index) => {
		if (!operation.tool_id) {
			throw new Error(
				`AINode ToolInvocation fixture ${operation.operation_id} is missing tool_id.`,
			);
		}
		const tool = {
			tool_invocation_id: operation.operation_id,
			tool_id: operation.tool_id,
			detail_availability: "available" as const,
			operation_status: "finished" as const,
			...(operation.outcome ? { outcome: operation.outcome } : {}),
			...(operation.terminal_at ? { terminal_at: operation.terminal_at } : {}),
			detail: {
				kind: "none" as const,
				omitted: false as const,
				omitted_chars: 0 as const,
				omitted_records: 0 as const,
			},
			operation_ref: operationRefFor(operation.operation_id),
		};
		const callOrdinal = index * 2 + 2;
		return [
			{
				item_id: `item_${operation.operation_id}_call`,
				conversation_id: AGENT_CONVERSATION_ID,
				item_ordinal: callOrdinal,
				item_kind: "tool_call" as const,
				producer_turn_id: producerTurnId,
				body: { kind: "none" as const },
				artifact_refs: [],
				tool,
				created_at: operation.created_at,
			},
			{
				item_id: `item_${operation.operation_id}_result`,
				conversation_id: AGENT_CONVERSATION_ID,
				item_ordinal: callOrdinal + 1,
				item_kind: "tool_result" as const,
				producer_turn_id: producerTurnId,
				body: { kind: "none" as const },
				artifact_refs: [],
				tool,
				created_at: operation.terminal_at ?? operation.updated_at,
			},
		];
	});
}

function aiNodeGuidanceQueueMessages() {
	return [
		aiNodeGuidanceQueueMessage(
			"message_guidance_consumed",
			"Inspect the current headers first.",
			"consumed",
			4,
		),
		aiNodeGuidanceQueueMessage(
			"message_guidance_running",
			"Run the focused verification next.",
			"running",
			5,
		),
		aiNodeGuidanceQueueMessage(
			"message_guidance_queued",
			"Preserve the public API.",
			"queued",
			6,
			0,
		),
		aiNodeGuidanceQueueMessage(
			"message_guidance_cancelled",
			"Skip the obsolete dependency change.",
			"cancelled",
			7,
		),
	];
}

function aiNodeGuidanceQueueMessage(
	messageId: string,
	text: string,
	queueStatus: "queued" | "running" | "consumed" | "cancelled",
	eventSeq: number,
	queuePosition?: number,
) {
	return {
		message_id: messageId,
		kind: "user_input",
		queue_status: queueStatus,
		...(queuePosition === undefined ? {} : { queue_position: queuePosition }),
		author_kind: "user",
		content_preview: preview(text),
		target_ref: messageRef(messageId),
		related_refs: [flowRef(), nodeRunRef(AI_NODE_RUN_ID)],
		read_model_hints: [],
		created_at: `2026-06-02T04:00:0${eventSeq}.000Z`,
		updated_at: `2026-06-02T04:00:0${eventSeq}.000Z`,
		created_event_seq: eventSeq,
		last_event_seq: eventSeq,
		flow_run_id: FLOW_RUN_ID,
		node_run_id: AI_NODE_RUN_ID,
		graph_version_id: GRAPH_VERSION_ID,
		graph_node_id: "plan_graph",
	};
}

/**
 * What the real Captain page reports for the Interrupt beside Send: available only for a running Captain reply the user may stop;
 * unavailable names why. The queued successor of a stopped reply is not stoppable yet.
 */
export function captainTurnInterrupt(): NonNullable<ConversationPageDTO["turn_interrupt"]> {
	if (fixtureState.captainQueueNeedsRecovery)
		return { available: false, reason: "interrupt_recovery_required" };
	const active =
		fixtureState.captainTurnStatus === "running" ||
		fixtureState.captainTurnStatus === "paused";
	return active && fixtureState.captainTurnControllable
		? { available: true, expected_turn_id: fixtureState.captainTurnId }
		: { available: false, reason: "interrupt_turn_unavailable" };
}

export function conversation(
	conversationId: string,
	title: string,
	messages: unknown[],
	options: {
		pendingInputRequests?: ConversationPageDTO["pending_input_requests"];
		retryableInterruptedTurnId?: string;
	} = {},
): ConversationPageDTO {
	const status =
		conversationId === AGENT_CONVERSATION_ID &&
		fixtureState.aiNodeConversationMode === "closed"
			? "closed"
			: "open";
	return buildFreshConversationPageFixture({
		sessionId: SESSION_ID,
		conversationId,
		title,
		status,
		owner:
			conversationId === CAPTAIN_CONVERSATION_ID
				? {
						kind: "actor",
						actor_id: "actor_captain",
						actor_kind: "captain",
						lifecycle: "active",
					}
				: {
						kind: "actor",
						actor_id: "actor_research",
						actor_kind: "nimbling",
						parent_actor_id: "actor_captain",
						lifecycle: "active",
					},
		now: NOW,
		messages,
		pendingInputRequests: options.pendingInputRequests,
		retryableInterruptedTurnId: options.retryableInterruptedTurnId,
		relatedRefs: [graphRef(), flowRef()],
		...(conversationId === CAPTAIN_CONVERSATION_ID
			? { turnInterrupt: captainTurnInterrupt() }
			: {}),
		...(conversationId === CAPTAIN_CONVERSATION_ID &&
		(fixtureState.captainTurnStatus || fixtureState.captainQueueNeedsRecovery)
			? {
					currentTurn: {
						turnId: fixtureState.captainQueueNeedsRecovery
							? "turn_captain_recovery_interrupted"
							: fixtureState.captainTurnId,
						status: fixtureState.captainQueueNeedsRecovery
							? "interrupted"
							: fixtureState.captainTurnControllable
								? fixtureState.captainTurnStatus!
								: "queued",
						text: fixtureState.captainQueueNeedsRecovery
							? "First queued prompt"
							: "Captain control request",
						...(fixtureState.captainQueueNeedsRecovery
							? { itemId: "message_captain_queue_1" }
							: {}),
					},
				}
			: {}),
	});
}

export function elementTree() {
	const graphTarget =
		fixtureState.graphTreeTarget === "preview" ? previewRef() : graphRef();
	const graphPageKind =
		fixtureState.graphTreeTarget === "preview"
			? "graph_preview"
			: "graph_version";
	return {
		status: "ok",
		session_id: SESSION_ID,
		root_element_id: ROOT_ELEMENT_ID,
		updated_at: NOW,
		nodes: [
			{
				element_id: ROOT_ELEMENT_ID,
				kind: "captain_agent",
				label: "Captain agent",
				status: "open",
				target_ref: actorRef("actor_captain"),
				page_ref: pageRef(
					ROOT_ELEMENT_ID,
					"captain_agent",
					actorRef("actor_captain"),
				),
			},
			{
				element_id: GRAPH_ELEMENT_ID,
				kind: graphPageKind,
				label: "Graph",
				status: "ready",
				target_ref: graphTarget,
				related_refs: [graphIdentityRef()],
				page_ref: pageRef(GRAPH_ELEMENT_ID, graphPageKind, graphTarget),
			},
			...(!fixtureState.secondGraphDeleted
				? [
						{
							element_id: SECOND_GRAPH_ELEMENT_ID,
							kind: "graph_preview",
							label: SECOND_GRAPH_NAME,
							status: "ready",
							target_ref: secondPreviewRef(),
							related_refs: [graphIdentityRef(SECOND_GRAPH_ID)],
							page_ref: pageRef(
								SECOND_GRAPH_ELEMENT_ID,
								"graph_preview",
								secondPreviewRef(),
							),
						},
					]
				: []),
			{
				element_id: FLOW_ELEMENT_ID,
				parent_element_id: GRAPH_ELEMENT_ID,
				kind: "flow_run",
				label: "FlowRun alpha",
				status: fixtureState.flowStatus,
				target_ref: flowRef(),
				related_refs: [graphIdentityRef()],
				page_ref: pageRef(FLOW_ELEMENT_ID, "flow_run", flowRef()),
			},
			{
				element_id: "element_graph_node_plan",
				parent_element_id: GRAPH_ELEMENT_ID,
				kind: "graph_node",
				label: "Plan graph node",
				status: "ready",
				target_ref: graphNodeRef("plan_graph"),
				related_refs: [graphIdentityRef()],
			},
			{
				element_id: AGENT_ELEMENT_ID,
				kind: "actor",
				label: "Research agent",
				status: "waiting",
				target_ref: actorRef("actor_research"),
				page_ref: pageRef(
					AGENT_ELEMENT_ID,
					"actor",
					actorRef("actor_research"),
				),
			},
			{
				element_id: "element_hidden_teammate",
				kind: "teammate",
				label: "Hidden persona",
				status: "ready",
				target_ref: {
					kind: "teammate",
					session_id: SESSION_ID,
					teammate_id: "teammate_hidden",
				},
			},
			{
				element_id: "element_hidden_operation",
				kind: "operation",
				label: "Completed file read",
				status: "done",
				target_ref: {
					kind: "operation",
					session_id: SESSION_ID,
					operation_id: "operation_done",
				},
			},
			{
				element_id: "element_hidden_output",
				kind: "output",
				label: "Output projection artifact",
				status: "done",
				target_ref: {
					kind: "output_node_emission",
					session_id: SESSION_ID,
					output_emission_id: "output_hidden",
				},
			},
		],
	};
}

export function elementPageRoute(
	elementId: string,
): AppServerReadRouteResponse {
	if (elementId === ROOT_ELEMENT_ID) {
		return route(200, {
			status: "ok",
			session_id: SESSION_ID,
			element_id: ROOT_ELEMENT_ID,
			page_kind: "captain_agent",
			title: "Captain agent",
			target_ref: actorRef("actor_captain"),
			breadcrumbs: [],
			body: captainConversation(),
			related_refs: [],
			actions: [],
			updated_at: NOW,
		});
	}
	if (elementId === AGENT_ELEMENT_ID) {
		return route(200, {
			status: "ok",
			session_id: SESSION_ID,
			element_id: AGENT_ELEMENT_ID,
			page_kind: "actor",
			title: "Research agent",
			target_ref: actorRef("actor_research"),
			breadcrumbs: [],
			body: {
				kind: "actor",
				session_id: SESSION_ID,
				actor: {
					actor_id: "actor_research",
					actor_kind: "nimbling",
					primary_conversation_id: AGENT_CONVERSATION_ID,
					depth: 1,
					child_count: 0,
					lifecycle: "waiting",
					created_at: NOW,
					updated_at: NOW,
					profile: {
						display_name: "Research agent",
						identity: "ordinary",
						teammate_status: "not_applicable",
						instruction_summary:
							"Investigate the HTTP service and report the durable result.",
						capability_summary: [
							"Policy: restricted",
							"Tools: search, file read",
							"Shell: disabled",
							"Agent spawn: deny",
							"TypeScript: allow",
						],
						provenance: {
							parent_actor_id: "actor_captain",
						},
					},
				},
				related_refs: [conversationRef(AGENT_CONVERSATION_ID)],
			},
			related_refs: [conversationRef(AGENT_CONVERSATION_ID)],
			actions: [],
			updated_at: NOW,
		});
	}
	return route(404, {
		status: "not_found",
		session_id: SESSION_ID,
		element_id: elementId,
	});
}

export function stringOr(value: unknown, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}

export function numberField(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? value
		: undefined;
}

export function elementTreeRoute(): AppServerReadRouteResponse {
	fixtureState.treeReads += 1;
	if (fixtureState.treeUnavailable) {
		return route(503, {
			status: "unavailable",
			code: "element_tree_unavailable",
		});
	}
	return route(200, elementTree());
}

export function route(
	httpStatus: number,
	body: unknown,
): AppServerReadRouteResponse {
	return { http_status: httpStatus, body };
}

const FIXTURE_PROCESS_REFS = ["process_fixture_a", "process_fixture_b"];

/** What the page's confirmation box shows for the fixture Session: the same numbers the next Stop or Kill reports. */
export function fixtureStopPreview(kind: "stop" | "kill"): SessionStopPreviewDTO {
	const captainRunning = fixtureState.captainTurnStatus === "running" || fixtureState.captainTurnStatus === "paused";
	const flowActive = ["running", "paused"].includes(fixtureState.flowStatus);
	const killRunning = fixtureState.stopActions.find((action) => action.kind === "kill" && action.phase === "recorded");
	return {
		status: "ok",
		session_id: SESSION_ID,
		kind,
		session_paused: fixtureState.sessionExecutionStatus !== "running",
		turns: { captain: captainRunning ? 1 : 0, teammate: 1, nimbling: 0, node: 0, other: 0, total: (captainRunning ? 1 : 0) + 1 },
		flow_run_ids: flowActive ? [FLOW_RUN_ID] : [],
		recovery_flow_run_ids: [],
		background_shells: kind === "kill" ? FIXTURE_PROCESS_REFS.length : 0,
		process_refs: kind === "kill" ? FIXTURE_PROCESS_REFS : [],
		reminders: kind === "kill" ? 1 : 0,
		held_queues: [{ queue_scope: `conversation:${CAPTAIN_CONVERSATION_ID}`, queued_count: 2 }],
		queued_notices: 0,
		retained: kind === "kill" ? { background_shells: 0, reminders: 0 } : { background_shells: FIXTURE_PROCESS_REFS.length, reminders: 1 },
		...(killRunning ? { kill_in_progress: { stop_action_id: killRunning.stop_action_id, client_command_id: killRunning.client_command_id, requested_at: NOW } } : {}),
		...(killRunning?.cleanup_state === "stalled" ? { kill_stalled: true as const } : {}),
		numbers_may_differ: true,
	};
}

function fixtureStopAttention() {
	const attention = sessionStopAttention(fixtureState.stopActions);
	return attention.kills.length || attention.held_queue_scopes.length || attention.exhausted_summaries.length ? attention : undefined;
}

/** Records a Stop or Kill the way the real transaction would, and ends it as `killOutcome` says. The pause state is left alone. */
function applyFixtureStop(kind: "stop" | "kill", clientCommandId: string): NonNullable<SessionPageDTO["stop_actions"]>[number] {
	const preview = fixtureStopPreview(kind);
	const stopActionId = `stop_action_fixture_${fixtureState.stopActions.length + 1}`;
	const failed = kind === "kill" && fixtureState.killOutcome === "failed";
	// A Kill whose cleanup stopped on a write that kept failing: the record is unfinished and nothing of the host runs it.
	const stalled = kind === "kill" && fixtureState.killOutcome === "stalled";
	// The standing the server would give: a command the host still holds that failed is open and retryable; the rest are closed.
	const step = (stepKey: string, result: string, detail: unknown = null) => {
		const open = stepKey.startsWith("process:") && result === "failed";
		return { step_key: stepKey, attempt: 1, result, detail: detail as never, recorded_at: NOW, resolved: !open, retryable: open, confirm_ended_available: false };
	};
	const action = {
		stop_action_id: stopActionId,
		client_command_id: clientCommandId,
		kind,
		requested_by: { kind: "user" },
		session_paused: fixtureState.sessionExecutionStatus !== "running",
		requested_at: NOW,
		phase: kind === "stop" ? "completed" : stalled ? "recorded" : failed ? "completed_with_failures" : "completed",
		...(stalled ? { cleanup_state: "stalled" } : {}),
		scope: {
			turn_ids: [], stopped_turns: [], flow_run_ids: preview.flow_run_ids, recovery_flow_run_ids: [], process_refs: preview.process_refs, reminder_ids: [],
			folded_notice_commands: [], held_queues: [], receivers: [], retained: preview.retained, counts: {},
		},
		resolution: { unresolved: failed ? 1 : 0, retryable: failed ? 1 : 0, needs_confirmation: 0 },
		steps: stalled
			? [step("turn:turn_fixture", "done")]
			: kind === "kill"
			? [
					step("turn:turn_fixture", "done"),
					step(`process:${FIXTURE_PROCESS_REFS[0]}`, failed ? "failed" : "done", failed ? { code: "shell_process_kill_failed", last_attempt: "kill_failed" } : { status: "terminal" }),
					step("reminders", "done", { cancelled: 1, already_decided: 0 }),
					step("complete", failed ? "completed_with_failures" : "completed"),
				]
			: [],
		receivers: [],
		held_queues: fixtureState.heldQueueScopes.map((queueScope) => ({ queue_scope: queueScope, hold_command_id: `hold_${queueScope}`, queued_count: 2, hold_in_effect: true, queue_held_now: true })),
	} as unknown as NonNullable<SessionPageDTO["stop_actions"]>[number];
	fixtureState.stopActions.unshift(action);
	if (preview.flow_run_ids.length) fixtureState.flowStatus = "cancelled";
	fixtureState.captainTurnStatus = undefined;
	return action;
}

export function createMutationFacades(): AppServerHttpMutationRouteFacades {
	return {
		session: {
			postSessionExecutionControlRoute: (ignoredContext, params, body) => {
				const payload = commandPayload(body);
				if (
					params.sessionId !== SESSION_ID ||
					payload.expected_control_sequence !==
						fixtureState.sessionControlSequence
				)
					return route(200, {
						status: "failed",
						command_id: commandId(body),
						command_type: `session.${params.action}`,
						error: {
							code: "session_control_stale",
							message: "Session control changed.",
						},
					});
				recordCommand(`session.${params.action}`, params, body);
				fixtureState.sessionExecutionStatus =
					params.action === "pause" ? "paused" : "running";
				fixtureState.sessionControlSequence += 1;
				return route(200, {
					status: "completed",
					command_id: commandId(body),
					command_type: `session.${params.action}`,
					result_ref: { kind: "session", session_id: SESSION_ID },
					read_model_hint: { kind: "session_page", session_id: SESSION_ID },
				});
			},
			// Stop and Kill answer by `status`, not as command results. Neither touches the pause state: a paused Session stays paused.
			postSessionStopRoute: async (ignoredContext, params, body) => {
				recordCommand(`session.${params.action}`, params, body);
				if (fixtureState.stopPostDelayMs) await new Promise((resolve) => setTimeout(resolve, fixtureState.stopPostDelayMs));
				if (fixtureState.stopPostOutcome === "failed")
					return route(200, { status: "failed", code: "session_stop_not_authorized", message: "The fixture refused this Stop." });
				const action = applyFixtureStop(params.action, commandId(body));
				return route(200, { status: "applied", kind: params.action, action, ...(params.action === "kill" ? { cleanup: "started" } : {}) });
			},
			postSessionKillRetryRoute: (ignoredContext, params, body) => {
				recordCommand("session.kill_retry", params, body);
				const action = fixtureState.stopActions.find((candidate) => candidate.stop_action_id === params.stopActionId);
				if (!action) return route(404, { status: "not_found", session_id: SESSION_ID, stop_action_id: params.stopActionId });
				if (action.phase === "recorded" && fixtureState.killRetryOutcome === "still_stalled") {
					// A disk that stays full: the cleanup still cannot write, the Kill stays recorded and stalled.
					return route(200, { status: "retry_started", stop_action_id: action.stop_action_id, retried: 0, steps_attempted: [], phase: "recorded", unresolved: 0, outcome: "still_stalled" });
				}
				if (action.phase === "recorded") {
					// A stalled Kill: Retry resumes its cleanup, which now finishes.
					action.phase = "completed";
					delete action.cleanup_state;
					action.steps = [...action.steps, { step_key: `process:${FIXTURE_PROCESS_REFS[0]}`, attempt: 1, result: "done", detail: { status: "terminal" }, recorded_at: NOW, resolved: true, retryable: false, confirm_ended_available: false }, { step_key: "complete", attempt: 1, result: "completed", detail: null, recorded_at: NOW, resolved: true, retryable: false, confirm_ended_available: false }];
					return route(200, { status: "retry_started", stop_action_id: action.stop_action_id, retried: 1, steps_attempted: [], phase: "completed", unresolved: 0, outcome: "completed" });
				}
				action.steps = action.steps.map((step) =>
					step.result === "failed" && step.retryable ? { ...step, attempt: step.attempt + 1, result: "done", detail: { status: "terminal" }, resolved: true, retryable: false } : step,
				);
				action.resolution = { unresolved: action.steps.filter((step) => !step.resolved).length, retryable: action.steps.filter((step) => step.retryable).length, needs_confirmation: action.steps.filter((step) => step.confirm_ended_available).length };
				return route(200, { status: "retry_started", stop_action_id: action.stop_action_id, retried: 1, steps_attempted: [], phase: "completed", unresolved: 0, outcome: "completed" });
			},
		},
		captainGraph: {
			postCaptainUserMessageRoute: (ignoredContext, params, body) => {
				fixtureState.captainPromptSubmitted = true;
				return route(200, {
					status: "completed",
					command_id: body.client_command_id,
					command_type: "captain_user_message",
					result_ref: messageRef("message_captain_command"),
					read_model_hint: {
						kind: "conversation_page",
						session_id: params.sessionId,
						conversation_id: CAPTAIN_CONVERSATION_ID,
					},
				});
			},
			postCaptainTurnControlRoute: (ignoredContext, params, body, action) => {
				recordCommand(`captain_turn.${action}`, params, body);
				if (action === "resume") {
					fixtureState.captainQueueResumed = true;
					fixtureState.captainQueueNeedsRecovery = false;
					fixtureState.captainTurnStatus = undefined;
				} else {
					fixtureState.captainTurnStatus =
						action === "pause"
							? "paused"
							: action === "continue"
								? "running"
								: undefined;
				}
				return route(200, {
					status: "completed",
					command_id: commandId(body),
					command_type: `captain_turn.${action}`,
					result_ref: {
						kind: "conversation_turn",
						session_id: params.sessionId,
						conversation_id: CAPTAIN_CONVERSATION_ID,
						turn_id: params.turnId,
					},
					read_model_hint: {
						kind: "conversation_page",
						session_id: params.sessionId,
						conversation_id: CAPTAIN_CONVERSATION_ID,
					},
				});
			},
			postGraphPreviewConfirmRoute: (ignoredContext, params, body) => {
				fixtureState.previewConfirmed = true;
				fixtureState.previewOnly = false;
				recordCommand("graph_preview.confirm", params, body);
				return route(200, {
					status: "completed",
					command_id: body.client_command_id,
					command_type: "graph_preview.confirm",
					result_ref: graphRef(),
					read_model_hint: {
						kind: "graph_version_page",
						session_id: params.sessionId,
						graph_version_id: GRAPH_VERSION_ID,
					},
				});
			},
			postGraphVersionRunRoute: (ignoredContext, params, body) => {
				fixtureState.flowRunCommandCreated = true;
				fixtureState.flowStatus = "running";
				recordCommand("graph_version.run", params, body);
				return route(200, {
					status: "completed",
					command_id: body.client_command_id,
					command_type: "graph_version.run",
					result_ref: flowRef(),
					read_model_hint: {
						kind: "flow_run_page",
						session_id: params.sessionId,
						flow_run_id: FLOW_RUN_ID,
					},
				});
			},
			postFlowRunRoute: (ignoredContext, params, body) => {
				fixtureState.previewConfirmed = true;
				fixtureState.flowRunCommandCreated = true;
				fixtureState.flowStatus = "running";
				recordCommand("graph.run.latest", params, body);
				return route(200, {
					status: "completed",
					command_id: body.client_command_id,
					command_type: "graph.run.latest",
					result_ref: flowRef(),
					read_model_hint: {
						kind: "flow_run_page",
						session_id: params.sessionId,
						flow_run_id: FLOW_RUN_ID,
					},
				});
			},
		},
		flow: {
			postFlowRunRestartRoute: (ignoredContext, params, body) => {
				recordCommand("flow_run.restart", params, body);
				return route(200, flowControlCommandResult(commandId(body), "flow_run.restart", params.flowRunId));
			},
			postFlowRunPauseRoute: (ignoredContext, params, body) => {
				recordCommand("flow_run.pause", params, body);
				return route(
					200,
					flowControlCommandResult(
						commandId(body),
						"flow_run.pause",
						params.flowRunId,
					),
				);
			},
			postFlowRunResumeRoute: (ignoredContext, params, body) => {
				recordCommand("flow_run.resume", params, body);
				return route(
					200,
					flowControlCommandResult(
						commandId(body),
						"flow_run.resume",
						params.flowRunId,
					),
				);
			},
			postFlowRunCancelRoute: (ignoredContext, params, body) => {
				recordCommand("flow_run.cancel", params, body);
				return route(
					200,
					flowControlCommandResult(
						commandId(body),
						"flow_run.cancel",
						params.flowRunId,
					),
				);
			},
			// The Interrupt beside Captain's Send box (`conversation.interrupt`): ends only the exact Turn the page named.
			postConversationPauseRoute: (ignoredContext, params, body) => {
				recordCommand("conversation.interrupt", params, body);
				if (
					params.conversationId !== CAPTAIN_CONVERSATION_ID ||
					commandPayload(body).expected_turn_id !== fixtureState.captainTurnId
				)
					return route(200, {
						status: "failed",
						command_id: commandId(body),
						command_type: "conversation.interrupt",
						error: { code: "interrupt_target_stale", message: "The Turn changed." },
					});
				if (fixtureState.captainStopPromotesSuccessor) {
					// The queued successor starts at once: it is not stoppable yet, and the old Turn id must not reach it.
					fixtureState.captainTurnStatus = "running";
					fixtureState.captainTurnId = "turn_captain_control_successor";
					fixtureState.captainTurnGeneration += 1;
					fixtureState.captainTurnControllable = false;
				} else fixtureState.captainTurnStatus = undefined;
				return route(200, {
					status: "completed",
					command_id: commandId(body),
					command_type: "conversation.interrupt",
					result_ref: {
						kind: "conversation_turn",
						session_id: params.sessionId,
						conversation_id: CAPTAIN_CONVERSATION_ID,
						turn_id: fixtureState.captainTurnId,
					},
					read_model_hint: {
						kind: "conversation_page",
						session_id: params.sessionId,
						conversation_id: CAPTAIN_CONVERSATION_ID,
					},
				});
			},
			postInputRequestAnswerRoute: (ignoredContext, params, body) => {
				recordCommand("input_request.answer", params, body);
				fixtureState.inputAnswerText = String(
					commandPayload(body).answer ?? "",
				);
				publishInputRequestUpdated();
				return route(
					200,
					flowControlCommandResult(
						commandId(body),
						"input_request.answer",
						FLOW_RUN_ID,
					),
				);
			},
			// Recorded only so the tests can show these requests are never sent: an interrupted Flow offers Restart alone.
			postRecoveryRestartRoute: (ignoredContext, params, body) => {
				recordCommand("recovery.restart", params, body);
				return route(
					200,
					flowControlCommandResult(
						commandId(body),
						"recovery.restart",
						FLOW_RUN_ID,
					),
				);
			},
			postRecoveryCancelRoute: (ignoredContext, params, body) => {
				recordCommand("recovery.cancel", params, body);
				return route(
					200,
					flowControlCommandResult(
						commandId(body),
						"recovery.cancel",
						FLOW_RUN_ID,
					),
				);
			},
		},
		aiNode: {
			postAINodeContinueRoute: (ignoredContext, params, body) => {
				recordCommand("ai_node.continue", params, body);
				return route(200, {
					status: "completed",
					command_id: commandId(body),
					command_type: "ai_node.continue",
					result_ref: {
						kind: "node_run",
						session_id: params.sessionId,
						flow_run_id: FLOW_RUN_ID,
						node_run_id: params.nodeRunId,
					},
					read_model_hint: {
						kind: "flow_run_page",
						session_id: params.sessionId,
						flow_run_id: FLOW_RUN_ID,
					},
				});
			},
			postAINodeMessageRoute: (ignoredContext, params, body) => {
				recordCommand("ai_node.message", params, body);
				return route(200, {
					status: "accepted",
					command_id: commandId(body),
					command_type: "ai_node.message",
					target_ref: {
						kind: "node_run",
						session_id: params.sessionId,
						flow_run_id: FLOW_RUN_ID,
						node_run_id: params.nodeRunId,
					},
					read_model_hint: {
						kind: "flow_run_page",
						session_id: params.sessionId,
						flow_run_id: FLOW_RUN_ID,
					},
				});
			},
		},
		teammateShell: {
			postTeammateCreateRoute: (ignoredContext, params, body) => {
				const payload = commandPayload(body);
				const id = String(payload.id ?? CREATED_TEAMMATE_ID);
				fixtureState.teammates.set(id, {
					teammate_id: id,
					name: String(payload.name ?? ""),
					description: String(payload.description ?? ""),
					prompt: String(payload.prompt ?? ""),
					tags: stringList(payload.tags),
					max_turns: numberField(payload.max_turns),
					ui: payload.ui as TeammateFixture["ui"],
					definition_hash: `hash_${id}_created`,
				});
				return route(
					200,
					teammateCommandResult(
						commandId(body),
						"teammate.create",
						params.sessionId,
						id,
					),
				);
			},
			patchTeammateUpdateRoute: (ignoredContext, params, body) => {
				const current = fixtureState.teammates.get(params.teammateId);
				const payload = commandPayload(body);
				if (current) {
					fixtureState.teammates.set(params.teammateId, {
						...current,
						name: stringOr(payload.name, current.name),
						description: stringOr(payload.description, current.description),
						prompt: stringOr(payload.prompt, current.prompt),
						ui: payload.ui === undefined ? current.ui : payload.ui as TeammateFixture["ui"],
						tags: Array.isArray(payload.tags)
							? stringList(payload.tags)
							: current.tags,
						max_turns:
							payload.max_turns === undefined
								? current.max_turns
								: numberField(payload.max_turns),
						definition_hash: `hash_${params.teammateId}_updated`,
					});
				}
				return route(
					200,
					teammateCommandResult(
						commandId(body),
						"teammate.update",
						params.sessionId,
						params.teammateId,
					),
				);
			},
			deleteTeammateRoute: (ignoredContext, params, body) => {
				fixtureState.teammates.delete(params.teammateId);
				return route(
					200,
					teammateCommandResult(
						commandId(body),
						"teammate.delete",
						params.sessionId,
						params.teammateId,
					),
				);
			},
			postTeammatesRefreshRoute: (ignoredContext, params, body) =>
				route(200, {
					status: "completed",
					command_id: commandId(body),
					command_type: "teammate.refresh",
					result_ref: { kind: "session", session_id: params.sessionId },
					read_model_hint: {
						kind: "teammate_list",
						session_id: params.sessionId,
					},
				}),
			// The "Move to background" click on a running foreground call of Captain.
			postToolCallMoveToBackgroundRoute: (ignoredContext, params, body) => {
				recordCommand("tool_call.move_to_background", params, body);
				const movable = params.operationId === MOVABLE_CALL_ID && (fixtureState.captainMovableCall === "shell" || fixtureState.captainMovableCall === "graph_run");
				if (!movable)
					return route(200, {
						status: "failed",
						command_id: commandId(body),
						command_type: "tool_call.move_to_background",
						error: { code: "tool_call_not_running", message: "This call is not running any more, so there is nothing to move to the background." },
					});
				fixtureState.captainMovableCall = "moved_shell";
				return route(200, {
					status: "completed",
					command_id: commandId(body),
					command_type: "tool_call.move_to_background",
					result_ref: operationRefFor(params.operationId),
					read_model_hint: {
						kind: "conversation_page",
						session_id: params.sessionId,
						conversation_id: CAPTAIN_CONVERSATION_ID,
					},
				});
			},
		},
	};
}

export function inputRequestFixture() {
	const answerText = fixtureState.inputAnswerText;
	return {
		input_request_id: INPUT_REQUEST_ID,
		flow_run_id: FLOW_RUN_ID,
		node_run_id: "node_run_shell",
		graph_node_id: "run_shell",
		source_kind: "approval",
		status: answerText === undefined ? "pending" : "answered",
		has_prompt: true,
		prompt_preview: preview("Approve the deployment target before continuing."),
		answer_label: "Approval answer",
		has_answer: answerText !== undefined,
		...(answerText === undefined
			? {}
			: {
					answer_preview: preview(answerText),
					answered_at: NOW,
				}),
		created_at: NOW,
		last_event_seq: 3,
	};
}

export function aiInputRequestFixture(): ConversationPageDTO["pending_input_requests"][number] {
	return {
		input_request_id: "input_request_ai_conversation",
		source_kind: "conversation",
		status: "pending",
		has_prompt: true,
		prompt_preview: preview("Which presentation theme should I use?"),
		...(fixtureState.aiInputQuestionnaire
			? {
					questions: [{
						id: "theme",
						header: "Theme",
						question: "Which presentation theme should I use?",
						options: [
							{ label: "Midnight (Recommended)", description: "Dark slides with bright accents." },
							{ label: "Daylight", description: "Light slides for projectors." },
						],
					}],
				}
			: { answer_label: "Your answer" }),
		has_answer: false,
		created_at: "2026-06-02T04:00:09.000Z",
	};
}

function conversationInputRequestFixture() {
	return {
		input_request_id: INPUT_REQUEST_ID,
		source_kind: "approval",
		status: "pending" as const,
		has_prompt: true,
		prompt_preview: preview("Approve the deployment target before continuing."),
		answer_label: "Approval answer",
		has_answer: false as const,
		created_at: NOW,
	};
}

export function flowRunTimeline(
	options: {
		afterEventSeq?: number;
		snapshotEventSeq?: number;
		limit?: number;
	} = {},
) {
	const detailRoutingItems = fixtureState.showDetailRouting
		? [aiRoutingTimelineItem(), outputRoutingTimelineItem()]
		: [];
	const firstExtraEventSeq = 4 + detailRoutingItems.length;
	const allItems = [
		{
			event_seq: 1,
			event_type: "flow_run.running" as const,
			occurred_at: "2026-06-02T04:00:01.000Z",
			title: "FlowRun started",
			summary: "Execution began.",
			subject: { kind: "flow_run" as const, subject_id: FLOW_RUN_ID },
			ancestry: flowTimelineAncestry(),
			refs: [flowRef()],
			detail: { status: "running" },
		},
		{
			event_seq: 2,
			event_type: "guard_check.recorded" as const,
			occurred_at: "2026-06-02T04:00:02.000Z",
			title: "Plan guard checked",
			summary: "Guard review passed.",
			subject: { kind: "guard_check" as const, subject_id: "guard_check_plan" },
			ancestry: {
				...flowTimelineAncestry(),
				node_run_id: AI_NODE_RUN_ID,
				graph_node_id: "plan_graph",
				node_attempt: 1,
				guard_check_id: "guard_check_plan",
			},
			refs: [graphNodeRef("plan_graph")],
			detail: { outcome: "passed" },
		},
		{
			event_seq: 3,
			event_type: "operation.running" as const,
			occurred_at: "2026-06-02T04:00:03.000Z",
			title: "Shell check started",
			summary: "A read-only shell process is still running.",
			subject: { kind: "operation" as const, operation_id: SHELL_OPERATION_ID },
			ancestry: {
				...flowTimelineAncestry(),
				node_run_id: "node_run_shell",
				execution_operation_ref: {
					kind: "operation",
					session_id: SESSION_ID,
					operation_id: SHELL_OPERATION_ID,
				},
				graph_node_id: "run_shell",
				node_attempt: 1,
				operation_id: SHELL_OPERATION_ID,
				operation_kind: "shell" as const,
			},
			refs: [operationRef()],
			detail: { operation_status: "running" },
		},
		...detailRoutingItems,
		...Array.from(
			{ length: fixtureState.timelineExtraItemCount },
			(ignoredValue, index) => flowRunTimelineExtraItem(firstExtraEventSeq + index),
		),
	];
	const snapshotEventSeq =
		options.snapshotEventSeq ?? allItems.at(-1)?.event_seq ?? 0;
	const limit = Math.min(options.limit ?? 100, 100);
	const afterEventSeq = options.afterEventSeq ?? 0;
	const boundedItems = allItems.filter(
		(item) =>
			item.event_seq > afterEventSeq && item.event_seq <= snapshotEventSeq,
	);
	const items = boundedItems.slice(0, limit);
	return {
		status: "ok",
		session_id: SESSION_ID,
		target: flowRef(),
		snapshot_event_seq: snapshotEventSeq,
		items,
		limit,
		oldest_event_seq: items.at(0)?.event_seq,
		newest_event_seq: items.at(-1)?.event_seq,
		has_older: afterEventSeq > 0,
		has_newer: boundedItems.length > items.length,
	};
}

function flowTimelineAncestry() {
	return {
		session_id: SESSION_ID,
		graph_id: GRAPH_ID,
		graph_snapshot_id: GRAPH_VERSION_ID,
		flow_run_id: FLOW_RUN_ID,
	};
}

export function aiRoutingTimelineItem() {
	return {
		event_seq: 4,
		event_type: "node_run.terminal" as const,
		occurred_at: "2026-06-02T04:00:04.000Z",
		title: "AI planning completed",
		summary: "Node status: succeeded",
		subject: { kind: "node_run" as const, subject_id: AI_NODE_RUN_ID },
		ancestry: {
			...flowTimelineAncestry(),
			node_run_id: AI_NODE_RUN_ID,
			graph_node_id: "plan_graph",
			node_attempt: 1,
			conversation_id: AGENT_CONVERSATION_ID,
		},
		refs: [nodeRunRef(AI_NODE_RUN_ID)],
		detail: { status: "succeeded" },
	};
}

export function outputRoutingTimelineItem() {
	return {
		event_seq: 5,
		event_type: "node_result.published" as const,
		occurred_at: "2026-06-02T04:00:05.000Z",
		title: "Final output recorded",
		summary: "Node result was recorded.",
		subject: {
			kind: "node_result" as const,
			subject_id: "node_result_runtime_a",
		},
		ancestry: {
			...flowTimelineAncestry(),
			node_run_id: OUTPUT_NODE_RUN_ID,
			graph_node_id: "finish",
			node_attempt: 1,
			node_result_id: "node_result_runtime_a",
		},
		refs: [nodeRunRef(OUTPUT_NODE_RUN_ID)],
	};
}

function outputNodeEmissionFixture() {
	return {
		output_emission_id: "output_emission_runtime_a",
		node_run_id: OUTPUT_NODE_RUN_ID,
		graph_node_id: "finish",
		source_node_result_id: "node_result_runtime_a",
		output_preview: preview(RUNTIME_A_OUTPUT),
		created_at: "2026-06-02T04:00:05.000Z",
	};
}

export function flowRunTimelineExtraItem(eventSeq: number) {
	return {
		event_seq: eventSeq,
		event_type: "flow_run.continued" as const,
		occurred_at: new Date(
			Date.parse("2026-06-02T04:00:00.000Z") + eventSeq * 1_000,
		).toISOString(),
		title: `Live timeline row ${eventSeq}`,
		summary: `Runtime update ${eventSeq} was recorded.`,
		subject: { kind: "flow_run" as const, subject_id: FLOW_RUN_ID },
		ancestry: flowTimelineAncestry(),
		refs: [flowRef()],
		detail: { status: "running" },
	};
}

export function graphVisualizer(
	view: "draft_graph_preview" | "graph_version" | "flow_run",
): GraphCanvasDTO {
	if (view === "draft_graph_preview") {
		return {
			preview_ref: previewRef(),
			preview_hash: GRAPH_PREVIEW_HASH,
			graph_version_id: undefined,
			flow_run_id: undefined,
			view,
			nodes: [
				graphNode(
					view,
					"preview_b_start",
					"Preview B start",
					"StartNode",
					"rounded",
					[],
				),
				graphNode(
					view,
					"preview_b_plan",
					"Preview B plan",
					"AINode",
					"rectangle",
					[{ kind: "guard", label: "preview-only", status: "passed" }],
				),
				graphNode(
					view,
					"preview_b_output",
					"Preview B output",
					"OutputNode",
					"output",
					[{ kind: "output", label: "preview-only" }],
				),
			],
			edges: [
				{ edge_id: "edge_preview_b_start_plan", from_node_id: "preview_b_start", to_node_id: "preview_b_plan", kind: "execution", label: "preview start", style_role: "execution" },
				{ edge_id: "edge_preview_b_plan_output", from_node_id: "preview_b_plan", to_node_id: "preview_b_output", kind: "execution", label: "preview result", input_name: "preview_result", style_role: "execution" },
			],
			variables: [],
			layout: {
				engine: "deterministic_layered",
				direction: "right",
				graph_hash: "preview_b_graph_hash",
				cache_key: "preview_b_fixture",
				nodes: [
					{
						graph_node_id: "preview_b_start",
						x: 0,
						y: 92,
						width: 190,
						height: 110,
					},
					{
						graph_node_id: "preview_b_plan",
						x: 320,
						y: 50,
						width: 270,
						height: 150,
					},
					{
						graph_node_id: "preview_b_output",
						x: 650,
						y: 55,
						width: 260,
						height: 140,
					},
				],
				edges: [],
			},
		};
	}
	return {
		preview_ref: undefined,
		preview_hash: undefined,
		graph_version_id: GRAPH_VERSION_ID,
		flow_run_id: view === "flow_run" ? FLOW_RUN_ID : undefined,
		view,
		nodes: [
			graphNode(view, "start", "Run start", "StartNode", "rounded", []),
			graphNode(
				view,
				"plan_graph",
				"Plan graph",
				"AINode",
				"rectangle",
				[{ kind: "guard", label: "review", status: "passed" }],
				[{ port: "out", checker_kinds: ["typescript_guard"] }],
			),
			graphNode(
				view,
				"run_shell",
				"Run shell check",
				"ToolNode",
				"rectangle",
				[
					{ kind: "guard", label: "input", status: "passed" },
					{
						kind: "shell",
						label: "shell",
						status: "running",
						target_ref: operationRef(),
					},
				],
				[{ port: "in", checker_kinds: ["not_null"] }],
			),
			graphNode(view, "finish", "Finish", "OutputNode", "output", [
				{ kind: "output", label: "result" },
			]),
		],
		edges: [
			{ edge_id: "edge_start_plan", from_node_id: "start", to_node_id: "plan_graph", kind: "execution", label: "start", style_role: "execution" },
			{ edge_id: "edge_plan_shell", from_node_id: "plan_graph", to_node_id: "run_shell", kind: "execution", label: "plan_doc", input_name: "plan_doc", style_role: "execution" },
			{ edge_id: "edge_shell_finish", from_node_id: "run_shell", to_node_id: "finish", kind: "execution", label: "stdout", input_name: "stdout", style_role: "execution" },
			{ edge_id: "edge_finish_retry", from_node_id: "finish", to_node_id: "run_shell", kind: "execution", label: "retry", style_role: "execution", back_edge: true },
		],
		variables: [
			{
				name: "joke_index",
				type: "number",
				has_initial: true,
				initial: 0,
				description: "Index of the next generated joke.",
				reader_graph_node_ids: ["plan_graph"],
				writer_graph_node_ids: ["run_shell"],
			},
		],
		layout: {
			engine: "deterministic_layered",
			direction: "right",
			graph_hash: "hash_fixture",
			cache_key: "fixture",
			nodes: [
				{ graph_node_id: "start", x: 0, y: 92, width: 190, height: 110 },
				{ graph_node_id: "plan_graph", x: 320, y: 50, width: 270, height: 150 },
				{ graph_node_id: "run_shell", x: 650, y: 50, width: 270, height: 150 },
				{ graph_node_id: "finish", x: 980, y: 55, width: 260, height: 140 },
			],
			edges: [
				{
					edge_id: "edge_plan_shell",
					bend_points: [
						{ x: 610, y: 125 },
						{ x: 610, y: 245 },
						{ x: 630, y: 245 },
						{ x: 630, y: 125 },
					],
				},
				{
					edge_id: "edge_finish_retry",
					bend_points: [
						{ x: 950, y: 125 },
						{ x: 950, y: -35 },
						{ x: 940, y: -35 },
						{ x: 940, y: 125 },
					],
				},
			],
		},
	};
}

export function flowRunPage(): FlowRunPageDTO {
	const flowRunStatus = fixtureState.flowStatus;
	const flowActive = ![
		"succeeded",
		"failed",
		"cancelled",
		"interrupted",
	].includes(flowRunStatus);
	// An interrupted Flow is offered one Restart, as the server's page does.
	const recoveryStatus = flowRunStatus === "interrupted";
	const targetRef = flowRef();
	const actions = recoveryStatus
		? [
				{
					action_id: "flow_run.restart",
					label: "Restart",
					kind: "command",
					target_ref: targetRef,
					disabled: false,
				},
			]
		: flowRunStatus === "paused"
			? [
					{
						action_id: "flow_run.resume",
						label: "Continue",
						kind: "command",
						target_ref: targetRef,
					},
					{
						action_id: "flow_run.cancel",
						label: "Stop",
						kind: "command",
						target_ref: targetRef,
					},
				]
			: flowActive
				? [
						{
							action_id: "flow_run.pause",
							label: "Pause",
							kind: "command",
							target_ref: targetRef,
						},
						{
							action_id: "flow_run.cancel",
							label: "Stop",
							kind: "command",
							target_ref: targetRef,
						},
					]
				: [];
	const page: FlowRunPageDTO = {
		status: "ok",
		kind: "flow_run",
		session_id: SESSION_ID,
		flow_run_id: FLOW_RUN_ID,
		graph_id: GRAPH_ID,
		graph_version_id: GRAPH_VERSION_ID,
		flow_status: flowRunStatus,
		created_at: NOW,
		started_at: NOW,
		updated_at: NOW,
		graph: graphVisualizer("flow_run"),
		nodes: [
			{
				node_run_id: AI_NODE_RUN_ID,
				graph_node_id: "plan_graph",
				attempt: 1,
				status: fixtureState.aiNodeStatus,
				execution_state: "ran",
				...(fixtureState.aiNodeConversationMode === "missing"
					? {}
					: { conversation_id: AGENT_CONVERSATION_ID }),
				has_error: false,
				created_at: NOW,
				pending_ai_node_user_message_count: 0,
				ai_node_runtime: {
					actor_id: "actor_research",
					...(fixtureState.aiNodeConversationMode === "missing"
						? {}
						: { conversation_id: AGENT_CONVERSATION_ID }),
					turn_id: AI_TURN_ID,
				},
				ready_event_seq: 2,
			},
			{
				node_run_id: "node_run_shell",
				execution_operation_ref: {
					kind: "operation",
					session_id: SESSION_ID,
					operation_id: SHELL_OPERATION_ID,
				},
				graph_node_id: "run_shell",
				attempt: 1,
				status: "running",
				execution_state: "ran",
				has_error: false,
				created_at: NOW,
				pending_ai_node_user_message_count: 0,
				ready_event_seq: 3,
			},
			{
				node_run_id: OUTPUT_NODE_RUN_ID,
				graph_node_id: "finish",
				attempt: 1,
				status: "succeeded",
				execution_state: "ran",
				has_error: false,
				created_at: NOW,
				terminal_at: "2026-06-02T04:00:05.000Z",
				pending_ai_node_user_message_count: 0,
				ready_event_seq: 5,
			},
		],
		outputs: [outputNodeEmissionFixture()],
		pending_ai_node_user_messages: [],
		actions,
		active_operations: [
			shellOperation(),
			...(fixtureState.showAiConversationRuntime ? [modelOperation()] : []),
		],
		recent_operations: [
			...(fixtureState.showFileChangeOperations
				? [
						...fileChangeOperations(),
						searchGrepOperation(),
						introspectionOperation(),
						failedGenericToolOperation(),
					]
				: []),
		],
		active_search_exhausted: true,
		recent_search_exhausted: true,
		variables: [
			{
				flow_run_id: FLOW_RUN_ID,
				graph_version_id: GRAPH_VERSION_ID,
				variable_name: "joke_index",
				variable_type: "number",
				description: "Index of the next generated joke.",
				has_initial: true,
				is_set: true,
				has_value: true,
				value_kind: "number",
				value_preview: preview("7"),
			},
		],
		guard_checks: [],
		guard_policy_decisions: [],
		node_results: [
			{
				node_result_id: "node_result_runtime_a",
				node_run_id: OUTPUT_NODE_RUN_ID,
				graph_node_id: "finish",
				attempt: 1,
				value_kind: "text",
				result_preview: preview(RUNTIME_A_OUTPUT),
				created_at: "2026-06-02T04:00:05.000Z",
			},
		],
		output_node_emissions: [outputNodeEmissionFixture()],
		...(recoveryStatus
			? {
					recovery: {
						needed: true,
						status: flowRunStatus,
						description: undefined,
						can_resume: false,
						can_restart: true,
						can_cancel: false,
						recommended_actions: ["recovery.restart"],
					},
				}
			: {}),
	};
	page.presentation = {
		graph_name: GRAPH_NAME,
		graph_revision_no: 1,
		run_index: 1,
		visits: page.nodes.map((node) => ({
			visit_id: node.node_run_id,
			graph_node_id: node.graph_node_id,
			visit_no: 1,
			label:
				page.graph.nodes.find(
					(item) => item.graph_node_id === node.graph_node_id,
				)?.label ?? node.graph_node_id,
			node_kind:
				page.graph.nodes.find(
					(item) => item.graph_node_id === node.graph_node_id,
				)?.node_kind ?? "AINode",
			status: node.status,
			execution_state: node.execution_state,
			attempts: [
				{
					...node,
					// Work that began has a start time, as real NodeRuns do; the timeline draws from it.
					...(!node.started_at && !["pending", "ready", "queued"].includes(node.status) ? { started_at: node.created_at } : {}),
					cause: "arrival",
					summary: "Fixture node execution",
					symbol: fixtureAttemptSymbol(node),
					detail_line: "Fixture node execution",
					...(node.started_at && node.terminal_at
						? {
								duration_ms:
									Date.parse(node.terminal_at) - Date.parse(node.started_at),
							}
						: {}),
				},
			],
			summary: "Fixture node execution",
		})),
		input_requests: fixtureState.showPendingInput
			? [
					{
						input_request_id: INPUT_REQUEST_ID,
						node_run_id: "node_run_input",
						graph_node_id: "input",
						asked_by: { kind: "input_node" as const, graph_node_id: "input", node_label: "Input", node_run_id: "node_run_input", flow_run_id: FLOW_RUN_ID, graph_id: GRAPH_ID, graph_version_id: GRAPH_VERSION_ID },
						status:
							fixtureState.inputAnswerText === undefined
								? "pending"
								: "answered",
						question: "Approve the deployment target before continuing.",
						answer_label: "Approval answer",
						created_at: NOW,
						...(fixtureState.inputAnswerText === undefined
							? {}
							: {
									answer_preview: {
										text: fixtureState.inputAnswerText,
										truncated: false,
									},
									answered_at: NOW,
								}),
					},
				]
			: [],
		outputs:
			flowRunStatus === "succeeded"
				? [
						{
							output_emission_id: "output_fixture",
							graph_node_id: "finish",
							label: "Finish result",
							text: fixtureState.flowFinalOutput,
							truncated: false,
							artifacts: [],
						},
					]
				: [],
	};
	for (let index = 0; index < fixtureState.progressExtraVisitCount; index++) {
		const original = page.presentation.visits[0]!;
		const nodeRunId = `node_run_plan_loop_${index + 2}`;
		page.presentation.visits.push({
			...original,
			visit_id: nodeRunId,
			visit_no: index + 2,
			status: "succeeded",
			attempts: [
				{
					...original.attempts[0]!,
					node_run_id: nodeRunId,
					status: "succeeded",
					symbol: "done",
					duration_ms: 1000,
				},
			],
		});
	}
	if (fixtureState.inspectorAudit) {
		const current = page.nodes[0]!;
		current.attempt = 2;
		current.status = "waiting_input";
		const visual = page.graph.nodes.find(
			(node) => node.graph_node_id === "plan_graph",
		)!;
		visual.runtime = {
			node_run_id: current.node_run_id,
			status: "waiting_input",
			execution_state: "ran",
			current: true,
			waiting_kind: "input",
		};
		const visit = page.presentation!.visits[0]!;
		visit.status = "waiting_input";
		const began = current.started_at ?? current.created_at;
		visit.attempts = [
			{
				...current,
				node_run_id: "node_run_plan_previous",
				attempt: 1,
				started_at: began,
				terminal_at: new Date(Date.parse(began) + 4_000).toISOString(),
				status: "succeeded",
				cause: "arrival",
				summary: "Prior attempt completed.",
				symbol: "done",
				duration_ms: 4_000,
				detail_line: "Done in 4s · output guard passed",
			},
			{
				...current,
				started_at: new Date(Date.parse(began) + 4_000).toISOString(),
				cause: "guard_repair",
				summary: "Current attempt awaits input.",
				symbol: "waiting",
				label: "waiting answer",
				detail_line: "Waiting for your answer · repair 1 of 2 for this node",
			},
		];
		page.guard_checks = [
			"incoming_contract",
			"input_guard",
			"output_guard",
		].map((guardId, index) => ({
			guard_check_id: `guard_audit_${index}`,
			guard_id: guardId,
			outcome: index === 2 ? "failed" : "passed",
			flow_run_id: FLOW_RUN_ID,
			node_run_id: current.node_run_id,
			graph_version_id: GRAPH_VERSION_ID,
			graph_node_id: "plan_graph",
			attempt: 2,
			has_result: true,
			result_ok: index !== 2,
			created_at: `2026-06-02T04:00:0${index}.000Z`,
		}));
	}
	return page;
}

/** Symbol the AppServer would derive for a fixture NodeRun; fixtures stay hand-built. */
function fixtureAttemptSymbol(
	node: Pick<NodeRunSummaryDTO, "status" | "execution_state">,
): FlowRunNodeAttemptSymbol {
	switch (node.status) {
		case "pending":
		case "ready":
			return "queued";
		case "running":
			return "running";
		case "waiting_input":
		case "waiting_agent":
		case "waiting_tool":
		case "waiting_interaction":
			return "waiting";
		case "succeeded":
			return node.execution_state === "completed" ? "done" : "ran";
		case "failed":
			return "failed";
		default:
			return "stopped";
	}
}

function fixtureInitialPrompt(): string {
	return fixtureState.inspectorAudit
		? AI_NODE_INITIAL_PROMPT.repeat(8) + " Exact Snapshot task ending."
		: AI_NODE_INITIAL_PROMPT;
}

export function graphVersionPage(graphId = GRAPH_ID): GraphVersionPageDTO {
	const secondGraph = graphId === SECOND_GRAPH_ID;
	const graphPayload = {
		contract: {
			variables: [
				{
					name: "joke_index",
					type: "number" as const,
					initial: 0,
					description: "Index of the next generated joke.",
				},
			],
			teammate_refs: [],
		},
		nodes: [
			{
				graph_node_id: "plan_graph",
				kind: "AINode" as const,
				label: "Plan graph",

				config: {
					initial_prompt: fixtureInitialPrompt(),
					context_mode: fixtureState.contextOriginMode,
				},
			},
		],
		edges: [],
	};
	return {
		status: "ok",
		session_id: SESSION_ID,
		graph_version_id: secondGraph ? SECOND_GRAPH_VERSION_ID : GRAPH_VERSION_ID,
		graph_id: graphId,
		revision_ordinal: secondGraph ? 2 : 1,
		name: secondGraph ? SECOND_GRAPH_NAME : GRAPH_NAME,
		execution_profile: secondGraph
			? SECOND_GRAPH_EXECUTION_PROFILE
			: GRAPH_EXECUTION_PROFILE,
		created_at: NOW,
		...(fixtureState.contextOriginMode === "fork_captain"
			? {
					fork_captain_origin: {
						captain_conversation_id: CAPTAIN_CONVERSATION_ID,
						captain_turn_id: "turn_captain",
						through_event_seq: 2,
					},
				}
			: {}),
		graph_payload: graphPayload,
		graph: graphVisualizer("graph_version"),
		actions: [],
	};
}

export function graphPreviewPage(graphId = GRAPH_ID): GraphPreviewDTO {
	const secondGraph = graphId === SECOND_GRAPH_ID;
	const graphPreviewId = secondGraph
		? SECOND_GRAPH_PREVIEW_ID
		: GRAPH_PREVIEW_ID;
	const previewHash = secondGraph
		? SECOND_GRAPH_PREVIEW_HASH
		: GRAPH_PREVIEW_HASH;
	return {
		status: "ok",
		session_id: SESSION_ID,
		graph_id: graphId,
		graph_preview_id: graphPreviewId,
		preview_hash: previewHash,
		revision_ordinal: secondGraph ? 2 : 1,
		graph_hash: secondGraph ? SECOND_GRAPH_HASH : GRAPH_HASH,
		name: secondGraph ? SECOND_GRAPH_NAME : GRAPH_NAME,
		execution_profile: secondGraph
			? SECOND_GRAPH_EXECUTION_PROFILE
			: GRAPH_EXECUTION_PROFILE,
		is_latest_revision: true,
		latest_preview_id: graphPreviewId,
		latest_preview_hash: previewHash,
		ai_node_context_origins: graphContextOrigins(),
		provenance: { kind: "create", initiated_by: GRAPH_REQUESTER },
		requester: GRAPH_REQUESTER,
		graph: graphVisualizer("draft_graph_preview"),
		draft_graph: {
			...graphVersionPage(graphId).graph_payload!,
			nodes: [
				{
					graph_node_id: "preview_b_plan",
					kind: "AINode",
					label: "Preview B plan",

					config: {
						initial_prompt: fixtureInitialPrompt().replace(
							"Exact Snapshot task ending.",
							"Exact Preview task ending.",
						),
						context_mode: "fresh",
					},
				},
			],
		},
		diagnostics: [
			{
				code: GRAPH_PREVIEW_DIAGNOSTIC,
				message:
					"Preview B carries a diagnostic that must not leak into runtime A.",
			},
		],
		validation_summary: {
			eligible_for_confirmation: true,
		},
		actions: [],
		created_at: NOW,
		confirmed_graph_version_id:
			!secondGraph && fixtureState.previewConfirmed
				? GRAPH_VERSION_ID
				: undefined,
	};
}

export function safeFixturePath(
	relativePath = "src/generated.ts",
): OperationPathSummaryDTO {
	return {
		value_kind: "absolute",
		is_absolute: true,
		inside_project: true,
		relative_path: relativePath,
		display_name: relativePath.split("/").at(-1),
	};
}

export function diffPreview(text: string) {
	return {
		text,
		truncated: false,
		omitted_chars: 0,
		max_chars: 12_000,
	};
}

export function jsonArraySummary(
	itemCount: number,
): ToolInvocationJsonSummaryDTO {
	return {
		value_kind: "array",
		item_count: itemCount,
		has_string_values: false,
		has_number_values: false,
		has_boolean_values: false,
		has_null_values: false,
		has_array_values: false,
		has_object_values: true,
	};
}

export function shellOutputSnapshot(): ShellLiveOutputSnapshotDTO {
	return {
		status: "ok",
		session_id: SESSION_ID,
		operation_id: SHELL_OPERATION_ID,
		process_ref: "process_shell_ready",
		storage_operation_status: "running",
		runtime_snapshot_status: "live",
		command: "bun run status",
		stdout: {
			text: "server ready\nfixture output",
			bytes: 27,
			truncated: false,
		},
		stderr: {
			text: "",
			bytes: 0,
			truncated: false,
		},
		stream_id: "stream_stdout",
		read_model_hints: [],
	};
}

export function operationDetailFixture(operationId: string) {
	if (operationId === SHELL_OPERATION_ID) return shellOperationDetail();
	if (operationId === INTROSPECTION_OPERATION_ID)
		return introspectionOperationDetail();
	if (operationId === SEARCH_GREP_OPERATION_ID)
		return searchGrepOperationDetail();
	if (operationId === GENERIC_FAILURE_OPERATION_ID)
		return failedGenericToolOperationDetail();
	if (
		operationId === FILE_WRITE_OPERATION_ID ||
		operationId === FILE_UPDATE_OPERATION_ID
	) {
		return fileChangeOperationDetail(operationId);
	}
	return undefined;
}

export function failedGenericToolOperationDetail(): OperationDetailDTO {
	return {
		status: "ok",
		session_id: SESSION_ID,
		view_boundary: { kind: "current_latest" },
		operation: failedGenericToolOperation(),
		title: "Graph validation fixture",
		summary: "Graph validation failed.",
		detail_kind: "tool",
		view: {
			kind: "tool",
			tool_invocation_id: "tool_invocation_graph_update_failure",
			tool_id: "tool:fixture.validate_graph",
			tool_kind: "framework",
			renderer_hint: "generic",
			invocation_surface: "captain_agent_tool_call",
			operation_status: "finished",
			outcome: "failure",
			has_input: true,
			input: {
				value_kind: "object",
				key_count: 1,
				keys: ["graph_id"],
				has_string_values: true,
				has_number_values: false,
				has_boolean_values: false,
				has_null_values: false,
				has_array_values: false,
				has_object_values: false,
			},
			input_value: { graph_id: "graph_fixture" },
			result_ok: false,
			result_summary: GENERIC_FAILURE_MESSAGE,
			structured_keys: ["diagnostics", "kind"],
			has_structured: true,
			structured: {
				value_kind: "object",
				key_count: 2,
				keys: ["diagnostics", "kind"],
				has_string_values: true,
				has_number_values: false,
				has_boolean_values: false,
				has_null_values: false,
				has_array_values: true,
				has_object_values: false,
			},
			structured_value: {
				kind: "graph_input_failed",
				diagnostics: [
					{
						code: "GRAPH_COMPILE_INVALID",
						message: GENERIC_FAILURE_MESSAGE,
						path: "$.nodes[2].config.code",
					},
				],
			},
			error: {
				code: "graph_revision_rejected",
				message: GENERIC_FAILURE_MESSAGE,
				retryable: true,
			},
		},
		evidence_refs: [],
		content_refs: [],
		related_refs: [flowRef(), nodeRunRef(AI_NODE_RUN_ID)],
		actions: [],
	};
}

export function introspectionOperationDetail(): OperationDetailDTO {
	return {
		status: "ok",
		session_id: SESSION_ID,
		view_boundary: { kind: "current_latest" },
		operation: introspectionOperation(),
		title: "Introspection query",
		summary: "Introspection query completed successfully.",
		detail_kind: "tool",
		view: {
			kind: "tool",
			tool_invocation_id: "tool_invocation_introspection",
			tool_id: "tool:introspection.query",
			tool_kind: "introspection",
			renderer_hint: "generic",
			invocation_surface: "ai_node_tool_call",
			operation_status: "finished",
			outcome: "success",
			result_summary: "Loaded 3 tool invocations evidence item(s).",
			introspection: {
				reason: "Audit the accessibility repair file modifications.",
				query_kind: "tool_invocations",
				dataset_label: "Tool invocations",
				scope: "selected_flow_run",
				scope_label: "Selected FlowRun",
				filters: [
					{ field: "tool_id", value: "tool:file.update" },
					{ field: "after_event_seq", value: 8 },
				],
				limit: 10,
				include_content: "preview",
				result_count: 3,
				result_truncated: false,
				evidence_truncated: true,
				records: [
					{
						ordinal: 0,
						value: {
							operation_id: "operation_file_update_a",
							tool_id: "tool:file.update",
							status: "finished",
							outcome: "success",
							target: "src/a.ts",
						},
					},
					{
						ordinal: 1,
						value: {
							operation_id: "operation_file_update_b",
							tool_id: "tool:file.update",
							status: "finished",
							outcome: "success",
							target: "src/b.ts",
						},
					},
					{
						ordinal: 2,
						value: {
							operation_id: "operation_file_update_c",
							tool_id: "tool:file.update",
							status: "finished",
							outcome: "failure",
							diagnostic: {
								code: "replacement_not_found",
								message: "The requested text was not found.",
							},
						},
					},
				],
			},
		},
		evidence_refs: [],
		content_refs: [],
		related_refs: [flowRef(), nodeRunRef(AI_NODE_RUN_ID)],
		actions: [],
	};
}

export function searchGrepOperationDetail(): OperationDetailDTO {
	return {
		status: "ok",
		session_id: SESSION_ID,
		view_boundary: { kind: "current_latest" },
		operation: searchGrepOperation(),
		title: "Search Grep",
		summary: "Found 3 matches in 2 project files.",
		detail_kind: "search",
		view: {
			kind: "search",
			tool_invocation_id: "tool_invocation_search_grep",
			tool_id: "tool:search.grep",
			tool_kind: "search",
			invocation_surface: "ai_node_tool_call",
			operation_status: "finished",
			outcome: "success",
			search_kind: "grep",
			query: "ctx.inputs",
			cwd_summary: {
				value_kind: "absolute",
				is_absolute: true,
				inside_project: true,
				relative_path: ".",
				display_name: "nimblings",
			},
			regex: false,
			case_sensitive: true,
			include_patterns: ["**/*.{ts,tsx}"],
			exclude_patterns: ["dist/**"],
			ignore_mode: "ripgrep defaults",
			hidden: false,
			no_ignore: false,
			match_count: 3,
			file_count: 2,
			duration_ms: 1834,
			records: [
				{
					ordinal: 0,
					path: "src/flow/node-runtimes.ts",
					line: 152,
					column: 18,
					text: "const inputs = ctx.inputs;",
				},
				{
					ordinal: 1,
					path: "src/typescriptExecution/service.ts",
					line: 87,
					column: 11,
					text: "return ctx.inputs;",
				},
			],
			truncated: false,
		},
		evidence_refs: [],
		content_refs: [],
		related_refs: [flowRef(), nodeRunRef(AI_NODE_RUN_ID)],
		actions: [],
	};
}

export function shellOperationDetail(): OperationDetailDTO {
	return {
		status: "ok",
		session_id: SESSION_ID,
		view_boundary: { kind: "current_latest" },
		operation: shellOperation(),
		title: "Shell readiness check",
		summary: "Reads readiness output from a background process.",
		detail_kind: "shell",
		graph_context: {
			graph_snapshot_id: GRAPH_VERSION_ID,
			flow_run_id: FLOW_RUN_ID,
			graph_node_id: "run_shell",
		},
		view: {
			kind: "shell",
			tool_invocation_id: "tool_invocation_shell",
			tool_id: "shell.exec",
			tool_kind: "builtin",
			invocation_surface: "app_server",
			operation_status: "running",
			command: "bun run status",
			process_ref: "process_shell_ready",
			process: {
				process_ref: "process_shell_ready",
				origin_tool_invocation_id: "tool_invocation_shell",
				operation_status: "running",
				command: "bun run status",
				stdout: {
					bytes: 12,
					truncated: false,
					tail: "server ready",
					max_tail_bytes: 8_192,
				},
				stderr: {
					bytes: 0,
					truncated: false,
					max_tail_bytes: 8_192,
				},
				created_at: "2026-06-02T04:00:02.000Z",
				started_at: "2026-06-02T04:00:02.000Z",
				updated_at: "2026-06-02T04:00:03.000Z",
			},
		},
		evidence_refs: [{ content_id: "content_stdout", role: "stdout" }],
		content_refs: ["content_stdout"],
		related_refs: [flowRef(), operationRef()],
		actions: [],
	};
}

export function fileChangeOperationDetail(
	operationId: string,
): OperationDetailDTO {
	const operation = fileChangeOperation(operationId);
	const base = {
		kind: "file_change" as const,
		tool_invocation_id: `tool_invocation_${operationId}`,
		tool_id: fileChangeToolId(operationId),
		tool_kind: "file",
		invocation_surface: "ai_node_tool_call",
		operation_status: "finished",
		outcome: "success",
	};
	const view =
		operationId === FILE_WRITE_OPERATION_ID
			? {
					...base,
					change_kind: "write" as const,
					target_path: safeFixturePath(),
					created: true,
					bytes_written: 41,
					after_hash: "after_write_hash",
					diff_ref: "content_file_write_diff",
					diff_preview: diffPreview(
						"Index: src/generated.ts\n--- src/generated.ts\tbefore\n+++ src/generated.ts\tafter\n@@ -0,0 +1,2 @@\n+export const answer = 42;\n+export const ready = true;\n",
					),
				}
			: {
					...base,
					change_kind: "update" as const,
					target_path: safeFixturePath(),
					replacements: 2,
					changed_ranges: jsonArraySummary(2),
					before_hash: "before_update_hash",
					after_hash: "after_update_hash",
					diff_ref: "content_file_update_diff",
					diff_preview: diffPreview(
						"Index: src/generated.ts\n--- src/generated.ts\tbefore\n+++ src/generated.ts\tafter\n@@ -1,2 +1,2 @@\n-export const answer = 42;\n+export const answer = 43;\n export const ready = true;\n",
					),
				};
	return {
		status: "ok",
		session_id: SESSION_ID,
		view_boundary: { kind: "current_latest" },
		operation,
		title: operation.title,
		summary: operation.summary,
		detail_kind: "file_change",
		view,
		evidence_refs: [],
		content_refs: [],
		related_refs: [flowRef(), nodeRunRef(AI_NODE_RUN_ID)],
		actions: [],
	};
}

export function sessionListItem(input: {
	sessionId: string;
	title: string;
	updatedAt: string;
	flowRunCount: number;
	activeFlowRunCount: number;
	sessionStatus?: "open";
	needsRecoveryFlowRunCount?: number;
	interruptedFlowRunCount?: number;
	reopenReportOpenItemCount?: number | null;
}): SessionListItemDTO {
	return {
		session_id: input.sessionId,
		title: input.title,
		session_status: input.sessionStatus ?? "open",
		captain_conversation_id: `conversation_${input.sessionId}`,
		captain_conversation_title: input.title,
		updated_at: input.updatedAt,
		conversation_count: 1,
		flow_run_count: input.flowRunCount,
		active_flow_run_count: input.activeFlowRunCount,
		interrupted_flow_run_count: input.interruptedFlowRunCount ?? 0,
		reopen_report_open_item_count: input.reopenReportOpenItemCount ?? null,
	};
}

export function sessionPage(): SessionPageDTO {
	const flowActive = ![
		"succeeded",
		"failed",
		"cancelled",
		"interrupted",
	].includes(fixtureState.flowStatus);
	const interrupted = fixtureState.flowStatus === "interrupted";
	const latestFlowRun = {
		flow_run_id: FLOW_RUN_ID,
		graph_id: GRAPH_ID,
		graph_version_id: GRAPH_VERSION_ID,
		status: fixtureState.flowStatus,
		created_at: NOW,
		started_at: NOW,
	};
	return {
		status: "ok",
		kind: "session",
		session_id: SESSION_ID,
		session_status: "open",
		execution_control: {
			status: fixtureState.sessionExecutionStatus,
			control_sequence: fixtureState.sessionControlSequence,
		},
		// The page lists the newest ten as history; what still needs the person is read from every action.
		...(fixtureState.stopActions.length ? { stop_actions: fixtureState.stopActions.slice(0, 10) } : {}),
		...(fixtureStopAttention() ? { stop_attention: fixtureStopAttention() } : {}),
		...(fixtureState.noticesAwaitingNextMessage
			? { notices_awaiting_next_message: { total: fixtureState.noticesAwaitingNextMessage, conversations: { [CAPTAIN_CONVERSATION_ID]: fixtureState.noticesAwaitingNextMessage } } }
			: {}),
		recent_flow_runs: fixtureState.previewOnly ? [] : [latestFlowRun],
		preview_graphs: fixtureState.previewOnly
			? [
					{
						graph_id: GRAPH_ID,
						graph_preview_id: GRAPH_PREVIEW_ID,
						name: GRAPH_NAME,
						revision_ordinal: 1,
						eligible_for_confirmation: true,
						created_at: NOW,
					},
				]
			: [],
		graphs: fixtureState.previewOnly
			? []
			: [
					{
						graph_id: GRAPH_ID,
						selected_graph_version_id: GRAPH_VERSION_ID,
						revision_ordinal: 1,
						snapshot_count: 1,
						name: GRAPH_NAME,
						execution_profile: GRAPH_EXECUTION_PROFILE,
						variables: [{ name: "joke_index", type: "number" }],
						latest_flow_run: latestFlowRun,
						created_at: NOW,
						updated_at: NOW,
					},
					...(!fixtureState.secondGraphDeleted
						? [
								{
									graph_id: SECOND_GRAPH_ID,
									selected_graph_version_id: SECOND_GRAPH_VERSION_ID,
									revision_ordinal: 2,
									snapshot_count: 2,
									name: SECOND_GRAPH_NAME,
									execution_profile: SECOND_GRAPH_EXECUTION_PROFILE,
									variables: [],
									created_at: NOW,
									updated_at: NOW,
								},
							]
						: []),
				],
		active_flow_run_ids: flowActive ? [FLOW_RUN_ID] : [],
		active_flow_runs: flowActive
			? [
					{
						flow_run_id: FLOW_RUN_ID,
						graph_id: GRAPH_ID,
						graph_version_id: GRAPH_VERSION_ID,
						status: fixtureState.flowStatus,
						created_at: NOW,
						started_at: NOW,
					},
				]
			: [],
		recovery: {
			recovery_flow_run_ids: [],
			interrupted_flow_run_ids: interrupted ? [FLOW_RUN_ID] : [],
		},
	};
}

export function createReadFacades(): Partial<AppServerReadRouteFacades> {
	return {
		getSessionStopPreviewRoute: (ignoredContext, params) => {
			if (params.sessionId !== SESSION_ID) return route(404, { status: "not_found", session_id: params.sessionId });
			if (params.kind !== "stop" && params.kind !== "kill")
				return route(400, { status: "invalid_request", code: "session_stop_preview_kind_invalid", message: "kind must be stop or kill." });
			return route(200, fixtureStopPreview(params.kind));
		},
		getQueuePageRoute: (ignoredContext, params) => {
			if (
				![
					"session:flow",
					`conversation:${AGENT_CONVERSATION_ID}`,
					`conversation:${CAPTAIN_CONVERSATION_ID}`,
				].includes(params.queueScope)
			)
				return route(404, {
					status: "not_found",
					session_id: params.sessionId,
					error: { code: "queue_not_found", message: "Unknown fixture queue." },
				});
			const isCaptain = params.queueScope === `conversation:${CAPTAIN_CONVERSATION_ID}`;
			const conversationId = isCaptain
				? CAPTAIN_CONVERSATION_ID
				: AGENT_CONVERSATION_ID;
			const queued =
				params.queueScope === "session:flow"
					? []
					: (isCaptain ? captainConversation() : agentConversation()).queued_inputs.map(
							(item) => ({
								commandId: item.command_id,
								itemId: item.item.item_id,
								text:
									item.item.body.kind === "text"
										? item.item.body.text
										: item.item.body.kind === "json"
											? item.item.body.preview
											: "",
							}),
						);
			if (!isCaptain && params.queueScope !== "session:flow")
				for (const command of fixtureState.commandInvocations.filter(
					(item) => item.commandType === "ai_node.message",
				))
					queued.push({
						commandId: command.clientCommandId,
						itemId: `input_${command.clientCommandId}`,
						text: orderedCommandText(command.payload),
					});
			const items = queued.map((item, index) => ({
				kind: "input",
				command_type: isCaptain ? "captain.send_message" : "ainode.send_message",
				command_id: item.commandId,
				input_item_id: item.itemId,
				conversation_id: conversationId,
				queue_seq: index + 1,
				effective_position: index + 1,
				...(fixtureState.thirdQueuedIsNotice && item.itemId === "message_captain_queue_3"
					? { can_edit: false, edit_unavailable_reason: "This is a runtime notice. It can be cancelled but not edited." }
					: { can_edit: true }),
				preview_parts: [{ type: "text", text: item.text }],
				preview_truncated: false,
				created_at: NOW,
				updated_at: NOW,
			}));
			return route(200, {
				status: "ok",
				kind: "queue",
				session_id: params.sessionId,
				queue_scope: params.queueScope,
				snapshot_event_seq: 100 + fixtureState.commandInvocations.length,
				held: false,
				pending_count: items.length,
				...(items[0]
					? {
							head_command_id: items[0].command_id,
							automatic_head_command_id: items[0].command_id,
						}
					: {}),
				items,
				page: { limit: params.limit ?? 30, has_more: false },
			});
		},
		getConversationSteersRoute: (ignoredContext, params) =>
			[CAPTAIN_CONVERSATION_ID, AGENT_CONVERSATION_ID].includes(
				params.conversationId,
			)
				? route(200, {
						status: "ok",
						kind: "turn_steers",
						session_id: params.sessionId,
						conversation_id: params.conversationId,
						snapshot_event_seq: 100,
						total_count: 0,
						items: [],
						page: { limit: params.limit ?? 50, has_more: false },
					})
				: route(404, {
						status: "not_found",
						session_id: params.sessionId,
						error: {
							code: "conversation_not_found",
							message: "Unknown fixture conversation.",
						},
					}),
		getSessionListRoute: () =>
			route(200, {
				status: "ok",
				sessions: [
					sessionListItem({
						sessionId: SESSION_ID,
						title: "Captain conversation",
						updatedAt: "2026-06-02T04:00:03.000Z",
						flowRunCount: 1,
						activeFlowRunCount: [
							"succeeded",
							"failed",
							"cancelled",
							"interrupted",
						].includes(fixtureState.flowStatus)
							? 0
							: 1,
						sessionStatus: "open",
						interruptedFlowRunCount:
							fixtureState.flowStatus === "interrupted" ? 1 : 0,
					}),
					sessionListItem({
						sessionId: ARCHIVE_SESSION_ID,
						title: "Previous planning pass",
						updatedAt: "2026-06-01T22:12:00.000Z",
						flowRunCount: 0,
						activeFlowRunCount: 0,
					}),
				],
			}),
		getSessionReopenReportsRoute: (ignoredContext, params) => route(200, { status: "ok", session_id: params.sessionId, snapshot_event_seq: 100, reports: [] }),
		getSessionPageRoute: (ignoredContext, params) =>
			params.sessionId === SESSION_ID
				? route(200, sessionPage())
				: route(404, { status: "not_found", session_id: params.sessionId }),
		getElementTreeRoute: (ignoredContext, params) =>
			params.sessionId === SESSION_ID
				? elementTreeRoute()
				: route(404, { status: "not_found", session_id: params.sessionId }),
		getSessionProcessesRoute: (ignoredContext, params) =>
			params.sessionId === SESSION_ID
				? route(200, {
						status: "ok",
						session_id: SESSION_ID,
						processes: [
							{
								process_ref: "process_shell_ready",
								operation_id: SHELL_OPERATION_ID,
								command: "bun run status",
								state: "running",
								runtime_owner: "held",
								can_stop: true,
								stops_with: "session",
								started_at: "2026-06-02T08:00:00.000Z",
							},
						],
						agents: [],
						running_count: 1,
						ended_total: 0,
						latest_event_seq: 1,
					})
				: route(404, { status: "not_found", session_id: params.sessionId }),
		getElementPageRoute: (ignoredContext, params) =>
			elementPageRoute(params.elementId),
		getConversationPageRoute: (ignoredContext, params) =>
			params.conversationId === CAPTAIN_CONVERSATION_ID
				? route(200, captainConversation())
				: params.conversationId === AGENT_CONVERSATION_ID &&
						fixtureState.aiNodeConversationMode !== "missing"
					? route(200, agentConversation())
					: route(404, {
							status: "not_found",
							session_id: params.sessionId,
							conversation_id: params.conversationId,
						}),
		getGraphVersionPageRoute: (ignoredContext, params) =>
			params.graphVersionId === GRAPH_VERSION_ID
				? route(200, graphVersionPage())
				: params.graphVersionId === SECOND_GRAPH_VERSION_ID &&
						!fixtureState.secondGraphDeleted
					? route(200, graphVersionPage(SECOND_GRAPH_ID))
					: route(404, {
							status: "not_found",
							session_id: params.sessionId,
							graph_version_id: params.graphVersionId,
						}),
		getGraphPreviewRoute: (ignoredContext, params) => {
			if (
				params.graphPreviewId === GRAPH_PREVIEW_ID &&
				fixtureState.captainPromptSubmitted
			) {
				return route(200, graphPreviewPage());
			}
			if (
				params.graphPreviewId === SECOND_GRAPH_PREVIEW_ID &&
				!fixtureState.secondGraphDeleted
			) {
				return route(200, graphPreviewPage(SECOND_GRAPH_ID));
			}
			return route(404, {
				status: "not_found",
				session_id: params.sessionId,
				graph_preview_id: params.graphPreviewId,
			});
		},
		getGraphVariableDetailRoute: (ignoredContext, params) => {
			if (
				params.sessionId === SESSION_ID &&
				params.graphId === GRAPH_ID &&
				params.variableName === "joke_index" &&
				(params.flowRunId === undefined || params.flowRunId === FLOW_RUN_ID)
			) {
				return route(200, graphVariableDetail(params.flowRunId));
			}
			return route(404, {
				status: "not_found",
				session_id: params.sessionId,
				graph_id: params.graphId,
				variable_name: params.variableName,
				flow_run_id: params.flowRunId,
			});
		},
		getFlowRunPageRoute: (ignoredContext, params) => {
			if (params.flowRunId === FLOW_RUN_ID) {
				fixtureState.flowReads += 1;
				return route(200, flowRunPage());
			}
			return route(404, {
				status: "not_found",
				session_id: params.sessionId,
				flow_run_id: params.flowRunId,
			});
		},
		getFlowRunSummaryRoute: (ignoredContext, params) => {
			if (params.flowRunId !== FLOW_RUN_ID)
				return route(404, {
					status: "not_found",
					session_id: params.sessionId,
					flow_run_id: params.flowRunId,
				});
			const page = flowRunPage();
			if (!page.presentation)
				throw new Error("Fixture FlowRun presentation missing.");
			const summary: FlowRunSummaryDTO = {
				status: "ok",
				kind: "flow_run_summary",
				session_id: page.session_id,
				flow_run_id: page.flow_run_id,
				graph_id: page.graph_id,
				graph_version_id: page.graph_version_id,
				flow_status: page.flow_status,
				control_state: page.control_state,
				created_at: page.created_at,
				started_at: page.started_at,
				updated_at: page.updated_at,
				terminal_at: page.terminal_at,
				latest_error: page.latest_error,
				work_protection: page.work_protection,
				recovery: page.recovery,
				actions: page.actions,
				presentation: {
					graph_name: page.presentation.graph_name,
					graph_revision_no: page.presentation.graph_revision_no,
					run_index: page.presentation.run_index,
					input_requests: page.presentation.input_requests,
					outputs: page.presentation.outputs,
				},
				current_work: currentFlowVisits(page).map((visit) => ({
					visit_id: visit.visit_id,
					label: visit.label,
					summary: visit.summary,
					symbol: visit.attempts.at(-1)?.symbol ?? "queued",
				})),
				latest_ai_node_result: (() => {
					const latest = latestAINodeResult(page);
					return latest
						? { label: latest.label, summary: latest.summary }
						: undefined;
				})(),
			};
			return route(200, summary);
		},
		getFlowRunTimelineRoute: (ignoredContext, params) =>
			params.flowRunId === FLOW_RUN_ID
				? route(200, flowRunTimeline(params.options))
				: route(404, {
						status: "not_found",
						session_id: params.sessionId,
						flow_run_id: params.flowRunId,
					}),
		getOperationDetailRoute: (ignoredContext, params) => {
			const detail = operationDetailFixture(params.operationId);
			return detail
				? route(200, detail)
				: route(404, {
						status: "not_found",
						session_id: params.sessionId,
						operation_id: params.operationId,
					});
		},
		getShellLiveOutputSnapshotRoute: (ignoredContext, params) =>
			params.operationId === SHELL_OPERATION_ID
				? route(200, shellOutputSnapshot())
				: route(404, {
						status: "not_found",
						session_id: params.sessionId,
						operation_id: params.operationId,
					}),
		getTeammateListRoute: (ignoredContext, params) =>
			params.sessionId === SESSION_ID
				? route(200, teammateListPage(params.sessionId))
				: route(404, { status: "not_found", session_id: params.sessionId }),
		getTeammateDetailRoute: (ignoredContext, params) => {
			const teammate = fixtureState.teammates.get(params.teammateId);
			return params.sessionId === SESSION_ID && teammate
				? route(200, {
						status: "ok",
						session_id: params.sessionId,
						teammate: teammateDetail(teammate),
					})
				: route(404, {
						status: "not_found",
						session_id: params.sessionId,
						teammate_id: params.teammateId,
					});
		},
	};
}

function graphVariableDetail(flowRunId?: string) {
	const flowActive = ![
		"succeeded",
		"failed",
		"cancelled",
		"interrupted",
	].includes(fixtureState.flowStatus);
	const declaration = {
		graph_preview_id: GRAPH_PREVIEW_ID,
		revision_ordinal: 1,
		is_latest: true,
		type: "number" as const,
		description: "Index of the next generated joke.",
		has_initial: true,
		initial_value_kind: "number",
		initial_value_preview: preview("0"),
		created_at: NOW,
	};
	const currentValue = {
		flow_run_id: FLOW_RUN_ID,
		graph_version_id: GRAPH_VERSION_ID,
		flow_status: fixtureState.flowStatus,
		flow_active: flowActive,
		variable_type: "number" as const,
		is_set: true,
		value_kind: "number",
		value_preview: preview("7"),
		updated_by_node_run_id: "node_run_shell",
		updated_by_graph_node_id: "run_shell",
		updated_by_operation_id: SHELL_OPERATION_ID,
		updated_at: "2026-06-02T04:00:03.000Z",
		last_event_seq: 3,
	};
	return {
		status: "ok",
		session_id: SESSION_ID,
		graph_id: GRAPH_ID,
		graph_name: GRAPH_NAME,
		variable_name: "joke_index",
		declaration: {
			graph_version_id: GRAPH_VERSION_ID,
			revision_ordinal: declaration.revision_ordinal,
			type: declaration.type,
			description: declaration.description,
			has_initial: declaration.has_initial,
			initial_value_kind: declaration.initial_value_kind,
			initial_value_preview: declaration.initial_value_preview,
			created_at: declaration.created_at,
		},
		selected_flow_run_id: flowRunId,
		current_value: currentValue,
		flow_values: [currentValue],
		flow_values_truncated: false,
	};
}

export const SESSION_ID = "session_webui_v1_fixture";

export const CAPTAIN_CONVERSATION_ID = "conversation_captain";

export const ARCHIVE_SESSION_ID = "session_webui_previous_fixture";

export const ROOT_ELEMENT_ID = "element_captain_agent";

export const GRAPH_ELEMENT_ID = "element_graph_confirmed";

export const SECOND_GRAPH_ELEMENT_ID = "element_graph_release_audit";

export const FLOW_ELEMENT_ID = "element_flow_alpha";

export const AGENT_ELEMENT_ID = "element_agent_research";

export const GRAPH_VERSION_ID = "graph_version_confirmed";

export const SECOND_GRAPH_VERSION_ID = "graph_version_release_readiness";

export const GRAPH_ID = "graph_webui_command";

export const SECOND_GRAPH_ID = "graph_release_readiness";

export const FLOW_RUN_ID = "flow_run_alpha";

export const GRAPH_PREVIEW_ID = "graph_preview_webui_command";

export const SECOND_GRAPH_PREVIEW_ID = "graph_preview_release_readiness";

export const GRAPH_PREVIEW_HASH = "preview_b_hash_webui_command";

export const SECOND_GRAPH_PREVIEW_HASH = "preview_hash_release_readiness";

export const GRAPH_HASH = "graph_hash_webui_command";

export const SECOND_GRAPH_HASH = "graph_hash_release_readiness";


export const GRAPH_NAME = "Replayable Java HTTP server repair";

export const SECOND_GRAPH_NAME = "Release readiness audit";

export const GRAPH_EXECUTION_PROFILE = Object.freeze({
	rerun: "safe" as const,
	recovery: "resume" as const,
	reason: "The fixture uses deterministic local operations.",
});

export const SECOND_GRAPH_EXECUTION_PROFILE = Object.freeze({
	rerun: "conditional" as const,
	recovery: "restart" as const,
	reason: "Review release inputs before starting another audit.",
});

export const GRAPH_REQUESTER = Object.freeze({
	kind: "captain_tool" as const,
	captain_conversation_id: CAPTAIN_CONVERSATION_ID,
	captain_turn_id: "turn_captain",
	tool_invocation_id: "tool_invocation_captain_graph_create",
});

export function graphContextOrigins() {
	const shared = {
		filter_policy: {
			policy_id: "nimblings.ai-node.captain-context",
			policy_version: 1,
		},
		selected_context_ref: `content_webui_${fixtureState.contextOriginMode}_captain_context`,
		selected_context_sha256:
			"0000000000000000000000000000000000000000000000000000000000000000",
	};
	return {
		plan_graph:
			fixtureState.contextOriginMode === "fork_captain"
				? {
						kind: "fork_captain" as const,
						parent_conversation_id: CAPTAIN_CONVERSATION_ID,
						through_turn_id: "turn_captain",
						through_event_seq: 41,
						...shared,
					}
				: { kind: "fresh" as const, ...shared },
	};
}

export const GRAPH_PREVIEW_DIAGNOSTIC = "PREVIEW_B_ONLY_DIAGNOSTIC";

export const AI_NODE_INITIAL_PROMPT =
	"Inspect the existing HTTP service, identify the smallest safe repair, and preserve its public API. " +
	"Use the available file and shell tools to make the change, run the focused tests, and report only evidence-backed results. Do not install dependencies or change unrelated files. " +
	"Keep the implementation direct and consistent with the project conventions. If a required input is genuinely missing, ask one concise question before continuing. " +
	"The final handoff must name the modified files, the checks actually executed, and any remaining risk. This final sentence verifies that the complete authored prompt can be expanded.";

export const AI_NODE_LONG_REPLY =
	"QA PASS. Eight actual complete untruncated File reads proved package 3af581a8af0670a6f61ba7b41e0a57d31644d59a2532789bc1df840b86165663, build script ea864db714b78a25c7264af15ee106bdc7d562e486757caa2d1b500c8e6b77bc, checker 9a46b9fb609cf43680889b870975cf01d41ff9126e6f8ec6b1015113a3abac63. This sentence is visible only after the full message loads.";

export const RUNTIME_A_OUTPUT = "Runtime A final output only.";

export const TEAMMATE_ID = "developer";

export const CREATED_TEAMMATE_ID = "reviewer";

export const AGENT_CONVERSATION_ID = "conversation_agent";

export const SHELL_OPERATION_ID = "operation_shell_ready";

export const AI_NODE_RUN_ID = "node_run_plan_ai";

export const OUTPUT_NODE_RUN_ID = "node_run_final_output";

export const FILE_WRITE_OPERATION_ID = "operation_file_write";

export const FILE_UPDATE_OPERATION_ID = "operation_file_update";

export const INTROSPECTION_OPERATION_ID = "operation_introspection_query";

export const SEARCH_GREP_OPERATION_ID = "operation_search_grep";

export const GENERIC_FAILURE_OPERATION_ID =
	"operation_generic_graph_update_failure";

export const GENERIC_FAILURE_MESSAGE =
	"Graph revision failed compilation: TypeScriptNode counter must return string Handoff Text.";

export const AI_TURN_ID = "turn_agent";

export const INPUT_REQUEST_ID = "input_request_approval";

export const STORAGE_SESSION_ID = "session_webui_storage";

export const STORAGE_CAPTAIN_CONVERSATION_ID = "conversation_webui_storage_captain";

export const STORAGE_CAPTAIN_TURN_ID = "turn_webui_storage_captain";

const STORAGE_FOLLOWUP_TURN_ID = "turn_webui_storage_followup";

export const STORAGE_GRAPH_VERSION_ID = "graph_version_webui_storage";

export const STORAGE_FLOW_RUN_ID = "flow_run_webui_storage";

export const STORAGE_SHELL_OPERATION_ID = "operation_webui_storage_shell";

export const STORAGE_SHELL_INVOCATION_ID =
	"tool_invocation_webui_storage_shell";

export const STORAGE_NODE_RUN_ID = "node_run_webui_storage_ai";

export const NOW = "2026-06-02T04:00:00.000Z";

export const RUN_OUTPUT_DIR = resolve(
	process.cwd(),
	process.env.NIMBLINGS_TEST_OUTPUT_DIR?.trim() ||
		join(
			"artifacts/test-runs",
			process.env.NIMBLINGS_TEST_RUN_ID?.trim() ||
				`webui-local-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${process.pid}`,
		),
);

export const EVIDENCE_DIR = join(RUN_OUTPUT_DIR, "webui");

export const NIMBLINGS_WEBUI_TEST_HTML = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="UTF-8" />
		<meta name="viewport" content="width=device-width, initial-scale=1.0" />
		<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" />
		<title>Nimblings</title>
	</head>
	<body>
		<div id="root"></div>
		<script type="module" src="/src/webUI/main.tsx"></script>
	</body>
</html>`;

export let appServer: AppServerNodeHttpListener | undefined;

export let viteServer: ViteDevServer | undefined;

export let baseUrl: string;

export let serverPushBus: ServerPushBus | undefined;

let pushSequence = 0;

export function nextPushSequence(): number {
	pushSequence += 1;
	return pushSequence;
}

export type BrowserDiagnostics = {
	pageErrors: string[];
	consoleErrors: string[];
	expectedConsoleErrors: string[];
};

export const browserDiagnosticsByPage = new WeakMap<Page, BrowserDiagnostics>();

export const fixtureState = {
	inspectorAudit: false,
	previewOnly: false,
	sessionExecutionStatus: "running" as "running" | "paused",
	sessionControlSequence: 0,
	treeUnavailable: false,
	treeReads: 0,
	captainPromptSubmitted: false,
	/** Captain's running foreground call on the transcript (the "Move to background" button), then moved by the click. */
	captainMovableCall: undefined as undefined | "shell" | "graph_run" | "moved_shell" | "teammate_shell",
	captainQueueNeedsRecovery: false,
	captainQueueResumed: false,
	captainTurnStatus: undefined as "running" | "paused" | "interrupted" | undefined,
	captainTurnId: "turn_captain_control",
	captainTurnGeneration: 1,
	captainTurnControllable: true,
	captainStopPromotesSuccessor: false,
	/** Session-wide Stop/Kill: the actions the page reads back, newest first. */
	stopActions: [] as NonNullable<SessionPageDTO["stop_actions"]>,
	/** What the next Kill's cleanup ends with: all done, or one command that did not die. */
	killOutcome: "completed" as "completed" | "failed" | "stalled",
	/** What Retry of a stalled Kill answers: it finishes it, or the cleanup still cannot write. */
	killRetryOutcome: "completed" as "completed" | "still_stalled",
	/** Queues the last Stop/Kill still holds, shown as "N queues are waiting for you". */
	heldQueueScopes: [] as string[],
	noticesAwaitingNextMessage: 0,
	/** How long the Stop/Kill POST is held before it answers, and whether it is refused (the Cancel-while-sending cases). */
	stopPostDelayMs: 0,
	stopPostOutcome: "applied" as "applied" | "failed",
	/** The third queued Captain prompt is a runtime notice: it can be cancelled but not edited. */
	thirdQueuedIsNotice: false,
	previewConfirmed: false,
	flowRunCommandCreated: false,
	timelineExtraItemCount: 0,
	progressExtraVisitCount: 0,
	flowStatus: "running",
	flowFinalOutput: "HTTP service verification completed successfully.",
	aiNodeStatus: "running",
	aiNodeConversationMode: "open" as "open" | "closed" | "missing",
	showPendingInput: false,
	inputAnswerText: undefined as string | undefined,
	showDetailRouting: false,
	showFileChangeOperations: false,
	showAiConversationRuntime: false,
	/** The AINode's pending question is a multiple-choice questionnaire. */
	aiInputQuestionnaire: false,
	pendingModelCallId: "model_call_pending",
	contextOriginMode: "fresh" as "fresh" | "fork_captain",
	secondGraphDeleted: false,
	graphTreeTarget: "version" as "version" | "preview",
	flowReads: 0,
	commandInvocations: [] as CommandInvocation[],
	teammates: new Map<string, TeammateFixture>([
		[
			TEAMMATE_ID,
			{
				teammate_id: TEAMMATE_ID,
				name: "Developer",
				description: "Implements small code changes and explains tradeoffs.",
				prompt: "You are a pragmatic implementation agent.",
				tags: ["code", "implementation"],
				max_turns: 6,
				definition_hash: "hash_developer_v1",
			},
		],
	]),
};

export function orderedCommandText(payload: Record<string, unknown>): string {
	const content = payload.input_content as
		| { parts?: Array<{ type: string; text?: string }> }
		| undefined;
	return (
		content?.parts
			?.filter((part) => part.type === "text")
			.map((part) => part.text ?? "")
			.join("\n") ?? ""
	);
}

export type CommandInvocation = {
	commandType: string;
	clientCommandId: string;
	params: Record<string, string>;
	payload: Record<string, unknown>;
};

export type TeammateFixture = {
	teammate_id: string;
	name: string;
	description: string;
	prompt: string;
	tags: string[];
	ui?: { color?: string; icon?: string };
	max_turns?: number;
	definition_hash: string;
};

/**
 * Each spec file that uses this harness registers its own lifecycle: Playwright
 * evaluates a shared module once per worker, so hooks declared at module scope
 * would attach only to the first file and leave later files on a closed server.
 */
export function registerWebUiHarnessLifecycle(): void {
test.beforeEach(async ({ page, browser }, testInfo) => {
	const cdp = await browser.newBrowserCDPSession();
	try {
		const browserProcesses = await cdp.send("SystemInfo.getProcessInfo");
		await writeFile(
			join(EVIDENCE_DIR, `browser-${process.pid}-${testInfo.testId}.json`),
			JSON.stringify(
				{ worker_pid: process.pid, processes: browserProcesses.processInfo },
				null,
				2,
			),
		);
	} finally {
		await cdp.detach();
	}
	resetInteractionFixtureState();
	const captainModelSelection = {
		status: "available",
		source: "current_configuration",
		scope: "captain",
		provider_id: "fixture",
		model_id: "fixture-model",
		reasoning_effort: null,
		effort_source: "provider_default",
	};
	await page.route(
		/\/sessions\/session_[a-f0-9]{32}\/conversations\/conversation_captain\/model-selection$/,
		(route) =>
			route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({
					status: "ok",
					model_selection: captainModelSelection,
				}),
			}),
	);
	await page.route("**/workspace", (route) =>
		route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				status: "ok",
				captain_model_selection: captainModelSelection,
			}),
		}),
	);
	const diagnostics: BrowserDiagnostics = {
		pageErrors: [],
		consoleErrors: [],
		expectedConsoleErrors: [],
	};
	browserDiagnosticsByPage.set(page, diagnostics);
	page.on("pageerror", (error) => {
		if (!isNormalizedResizeObserverMessage(error.message)) {
			diagnostics.pageErrors.push(error.message);
		}
	});
	page.on("console", (message) => {
		if (
			message.type() === "error" &&
			!isNormalizedResizeObserverMessage(message.text())
		) {
			diagnostics.consoleErrors.push(message.text());
		}
	});
	await page.addInitScript(() => {
		const normalizedMessages = new Set([
			"ResizeObserver loop limit exceeded",
			"ResizeObserver loop completed with undelivered notifications.",
		]);
		window.addEventListener(
			"error",
			(event) => {
				if (normalizedMessages.has(event.message)) {
					event.preventDefault();
					event.stopImmediatePropagation();
				}
			},
			true,
		);
	});
});

test.afterEach(async ({ page }) => {
	await captureE2eBrowserCoverage(page);
	const diagnostics = browserDiagnosticsByPage.get(page);
	expect(
		diagnostics?.pageErrors ?? [],
		"unexpected browser page errors",
	).toEqual([]);
	expect(
		diagnostics?.consoleErrors ?? [],
		"browser console error ledger",
	).toEqual(diagnostics?.expectedConsoleErrors ?? []);
	fixtureState.showDetailRouting = false;
	fixtureState.showFileChangeOperations = false;
	fixtureState.showAiConversationRuntime = false;
	fixtureState.pendingModelCallId = "model_call_pending";
	fixtureState.graphTreeTarget = "version";
	fixtureState.contextOriginMode = "fresh";
	fixtureState.secondGraphDeleted = false;
});

test.beforeAll(async () => {
	await resetArtifactDirs();
	serverPushBus = createInMemoryServerPushBus();
	const context = {
		sessionId: SESSION_ID,
		projectRoot: process.cwd(),
		serverPushBus,
	} as AppServerContext;
	appServer = await listenAppServerNodeHttpServer(context, {
		readFacades: createReadFacades(),
		mutationFacades: createMutationFacades(),
	});
	const vite = await startViteProxy(appServer.url);
	viteServer = vite.server;
	baseUrl = vite.baseUrl;
	await appendE2eRuntimeEvidence({
		kind: "started",
		pid: process.pid,
		app_server_process_pid: process.pid,
		vite_process_pid: process.pid,
		listener_process_model:
			"AppServer and Vite listeners run in the Playwright test worker",
		app_server_url: appServer.url,
		web_url: baseUrl,
		vite_requested_port: vite.requestedPort,
		vite_strict_port: vite.strictPort,
		vite_dynamic_port_allocated: vite.strictPort,
		run_root: RUN_OUTPUT_DIR,
	});
	await writeFile(
		join(EVIDENCE_DIR, `runtime-${process.pid}.json`),
		JSON.stringify(
			{
				pid: process.pid,
				app_server_url: appServer.url,
				web_url: baseUrl,
				host: "127.0.0.1",
				run_root: RUN_OUTPUT_DIR,
			},
			null,
			2,
		),
	);
});

test.afterAll(async () => {
	serverPushBus?.closeSession(SESSION_ID);
	closeAllConnections(appServer?.server);
	closeAllConnections(viteServer?.httpServer);
	await Promise.allSettled([appServer?.close(), viteServer?.close()]);
	let coverageError: unknown;
	try {
		await writeE2eProcessCoverage();
	} catch (error) {
		coverageError = error;
	}
	await appendE2eRuntimeEvidence({
		kind: "stopped",
		pid: process.pid,
		app_server_process_pid: process.pid,
		vite_process_pid: process.pid,
		app_server_url: appServer?.url,
		web_url: baseUrl,
		run_root: RUN_OUTPUT_DIR,
		listeners_closed: true,
		coverage_written: coverageError === undefined,
	});
	await writeFile(
		join(EVIDENCE_DIR, `runtime-${process.pid}-stopped.json`),
		JSON.stringify(
			{
				pid: process.pid,
				app_server_url: appServer?.url,
				web_url: baseUrl,
				listeners_closed: true,
			},
			null,
			2,
		),
	);
	if (coverageError) throw coverageError;
});
}

export function resetInteractionFixtureState() {
	fixtureState.aiInputQuestionnaire = false;
	fixtureState.captainPromptSubmitted = false;
	fixtureState.captainMovableCall = undefined;
	fixtureState.previewConfirmed = false;
	fixtureState.flowRunCommandCreated = false;
	fixtureState.treeUnavailable = false;
	fixtureState.progressExtraVisitCount = 0;
	fixtureState.inspectorAudit = false;
	fixtureState.previewOnly = false;
	fixtureState.sessionExecutionStatus = "running";
	fixtureState.sessionControlSequence = 0;
	fixtureState.flowStatus = "running";
	fixtureState.flowFinalOutput =
		"HTTP service verification completed successfully.";
	fixtureState.aiNodeStatus = "running";
	fixtureState.aiNodeConversationMode = "open";
	fixtureState.showPendingInput = false;
	fixtureState.inputAnswerText = undefined;
	fixtureState.showDetailRouting = false;
	fixtureState.showFileChangeOperations = false;
	fixtureState.showAiConversationRuntime = false;
	fixtureState.pendingModelCallId = "model_call_pending";
	fixtureState.captainQueueNeedsRecovery = false;
	fixtureState.captainQueueResumed = false;
	fixtureState.captainTurnStatus = undefined;
	fixtureState.captainTurnId = "turn_captain_control";
	fixtureState.captainTurnGeneration = 1;
	fixtureState.captainTurnControllable = true;
	fixtureState.captainStopPromotesSuccessor = false;
	fixtureState.stopActions = [];
	fixtureState.killOutcome = "completed";
	fixtureState.killRetryOutcome = "completed";
	fixtureState.heldQueueScopes = [];
	fixtureState.noticesAwaitingNextMessage = 0;
	fixtureState.stopPostDelayMs = 0;
	fixtureState.stopPostOutcome = "applied";
	fixtureState.thirdQueuedIsNotice = false;
	fixtureState.graphTreeTarget = "version";
	fixtureState.contextOriginMode = "fresh";
	fixtureState.secondGraphDeleted = false;
	fixtureState.commandInvocations.length = 0;
}

export async function openFlowRun(page: Page) {
	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	await expect(page.locator(".flow-run-state-page")).toBeVisible();
}

export async function openAINodeHarness(page: Page) {
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	await expect(page.locator("[data-testid='graph-canvas']")).toBeVisible();
	await page.locator(".react-flow__node", { hasText: "Plan graph" }).click();
	await page.getByRole("button", { name: "Open conversation" }).click();
	// One conversation page for the node: the AINode's own agent Conversation, in its own tab.
	await expect(page.locator(AI_NODE_PAGE)).toBeVisible();
	await expect(page.locator(`${AI_NODE_TAB}.active`)).toContainText("Plan graph");
}

/** The conversation page that opens for the Plan graph AINode (its agent Conversation). */
export const AI_NODE_PAGE = `.conversation-page[data-conversation-id="${AGENT_CONVERSATION_ID}"]`;
/** Its tab: an Agent tab keyed by the exact Conversation, titled with the node's name. */
export const AI_NODE_TAB = `.tab:has([id="nimblings-tab-${encodeURIComponent(`agent:${AGENT_CONVERSATION_ID}`)}"])`;

export async function waitForCommand(commandType: string, count = 1) {
	await expect
		.poll(
			() =>
				fixtureState.commandInvocations.filter(
					(command) => command.commandType === commandType,
				).length,
		)
		.toBe(count);
}

export function commandByType(commandType: string): CommandInvocation {
	const command = fixtureState.commandInvocations.find(
		(candidate) => candidate.commandType === commandType,
	);
	if (!command) throw new Error(`Missing ${commandType} command.`);
	return command;
}

export function expectUniqueWebCommandIds(commands: CommandInvocation[]) {
	const commandIds = commands.map((command) => command.clientCommandId);
	expect(
		commandIds.every((commandId) => /^client_command_web_/.test(commandId)),
	).toBe(true);
	expect(new Set(commandIds).size).toBe(commandIds.length);
}

export async function expectElementCenterUncovered(locator: Locator) {
	await expect(locator).toBeVisible();
	await locator.scrollIntoViewIfNeeded();
	const result = await locator.evaluate((element) => {
		const rect = element.getBoundingClientRect();
		const x = Math.min(
			window.innerWidth - 1,
			Math.max(0, rect.left + rect.width / 2),
		);
		const y = Math.min(
			window.innerHeight - 1,
			Math.max(0, rect.top + rect.height / 2),
		);
		const hit = document.elementFromPoint(x, y);
		return {
			width: rect.width,
			height: rect.height,
			insideViewport:
				rect.right > 0 &&
				rect.bottom > 0 &&
				rect.left < window.innerWidth &&
				rect.top < window.innerHeight,
			uncovered: hit === element || (hit ? element.contains(hit) : false),
		};
	});
	expect(result.width).toBeGreaterThan(0);
	expect(result.height).toBeGreaterThan(0);
	expect(result.insideViewport).toBe(true);
	expect(result.uncovered).toBe(true);
}

export async function waitForStablePaint(page: Page) {
	await page.evaluate(
		() =>
			new Promise<void>((resolve) => {
				setTimeout(() => {
					requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
				}, 75);
			}),
	);
}

export function storageBackedDraftGraph(): DraftGraph {
	return {
		contract: { variables: [], teammate_refs: [] },
		nodes: [
			{
				graph_node_id: "start",
				kind: "StartNode",
				label: "Start",

				config: {},
			},
			{
				graph_node_id: "ai_complete",
				kind: "AINode",
				label: "Design Java HTTP server",

				config: {
					initial_prompt:
						"Design a dependency-free Java HTTP server with /hello and /health routes.",
					context_mode: "fresh",
				},
			},
			{
				graph_node_id: "output",
				kind: "OutputNode",
				label: "Show run commands",

				config: { title: "Show run commands" },
			},
			{
				graph_node_id: "end",
				kind: "EndNode",
				label: "End",

				config: {},
			},
		],
		edges: [
			{ edge_id: "e_start_ai_complete", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "ai_complete" } },
			{ edge_id: "e_ai_complete_output", kind: "execution", from: { graph_node_id: "ai_complete" }, to: { graph_node_id: "output" } },
			{ edge_id: "e_output_end", kind: "execution", from: { graph_node_id: "output" }, to: { graph_node_id: "end" } },
		],
	};
}

export function javaHttpServerHistoryMessages(): Array<{
	eventId: string;
	messageId: string;
	occurredAt: string;
	kind: string;
	authorKind: string;
	authorRef: string;
	contentText: string;
}> {
	return [
		{
			eventId: "evt_webui_storage_java_history_plan",
			messageId: "message_webui_storage_java_plan",
			occurredAt: "2026-06-02T05:00:03.100Z",
			kind: "assistant_output",
			authorKind: "assistant",
			authorRef: "actor_captain",
			contentText:
				"I will keep it dependency-free and use com.sun.net.httpserver.HttpServer so it can run with plain javac/java.",
		},
		{
			eventId: "evt_webui_storage_java_history_file",
			messageId: "message_webui_storage_java_file",
			occurredAt: "2026-06-02T05:00:03.200Z",
			kind: "tool_result",
			authorKind: "tool",
			authorRef: "tool:file.write",
			contentText:
				"Created src/main/java/example/Main.java with /hello returning text and /health returning a basic status response.",
		},
		{
			eventId: "evt_webui_storage_java_history_followup",
			messageId: "message_webui_storage_java_followup",
			occurredAt: "2026-06-02T05:00:03.300Z",
			kind: "user_input",
			authorKind: "user",
			authorRef: "user_webui_storage",
			contentText:
				"Add JSON for /health and include the exact commands to compile and run it.",
		},
		{
			eventId: "evt_webui_storage_java_history_final",
			messageId: "message_webui_storage_java_final",
			occurredAt: "2026-06-02T05:00:03.400Z",
			kind: "assistant_output",
			authorKind: "assistant",
			authorRef: "actor_captain",
			contentText:
				'Updated /health to return {"status":"ok"}; compile with javac src/main/java/example/Main.java and run with java -cp src/main/java example.Main.',
		},
		{
			eventId: "evt_webui_storage_java_history_verified",
			messageId: "message_webui_storage_java_verified",
			occurredAt: "2026-06-02T05:00:03.500Z",
			kind: "assistant_output",
			authorKind: "assistant",
			authorRef: "actor_captain",
			contentText:
				"Verified the history: request, implementation plan, file creation result, follow-up change, and final run instructions are all visible.",
		},
	];
}

export async function appendStorageHistoryMessage(
	db: SessionDbHandle,
	input: ReturnType<typeof javaHttpServerHistoryMessages>[number],
): Promise<void> {
	if (input.kind === "user_input") {
		terminalizeTurn(db, {
			turn_id: STORAGE_CAPTAIN_TURN_ID,
			status: "completed",
			terminal_at: input.occurredAt,
		});
		const accepted = submitCommand(db, {
			client_command_id: "client_command_webui_storage_followup",
			command_type: "captain.send_message",
			conversation_id: STORAGE_CAPTAIN_CONVERSATION_ID,
			input: { text: input.contentText },
			server_ids: {
				command_id: "command_webui_storage_followup",
				input_item_id: input.messageId,
			},
			now: input.occurredAt,
		});
		if (accepted.kind !== "accepted") {
			throw new Error(`Storage history Command was ${accepted.kind}.`);
		}
		applyQueuedCommand(
			db,
			"command_webui_storage_followup",
			{ turn_id: STORAGE_FOLLOWUP_TURN_ID },
			input.occurredAt,
		);
		startTurn(db, STORAGE_FOLLOWUP_TURN_ID, input.occurredAt);
		return;
	}
	const producerTurnId =
		input.messageId === "message_webui_storage_java_plan" ||
		input.messageId === "message_webui_storage_java_file"
			? STORAGE_CAPTAIN_TURN_ID
			: STORAGE_FOLLOWUP_TURN_ID;
	db.transaction((tx) =>
		appendAcceptedItemInTx(tx, {
			item_id: input.messageId,
			conversation_id: STORAGE_CAPTAIN_CONVERSATION_ID,
			item_kind:
				input.kind === "assistant_output" ? "assistant_output" : "tool_result",
			text_body: input.contentText,
			producer_turn_id: producerTurnId,
			created_at: input.occurredAt,
		}),
	);
	if (input.messageId === "message_webui_storage_java_verified") {
		terminalizeTurn(db, {
			turn_id: STORAGE_FOLLOWUP_TURN_ID,
			status: "completed",
			terminal_at: input.occurredAt,
		});
	}
}

export async function seedStorageBackedSession(
	db: SessionDbHandle,
): Promise<void> {
	const compiled = await compileGraph(
		{
			draft: storageBackedDraftGraph(),
			actor: {
				actor_id: "actor_captain",
				actor_kind: "captain",
				captain_capability: true,
			},
			projectRoot: db.session.project_root,
		},
		{},
	);
	if (!compiled.ok) {
		const diagnostics = compiled.diagnostics
			.map(
				(diagnostic) =>
					`${diagnostic.code} ${diagnostic.path}: ${diagnostic.message}`,
			)
			.join("; ");
		throw new Error(
			`Storage-backed WebUI graph did not compile: ${diagnostics}`,
		);
	}
	const graphPayload = {
		contract: compiled.compiled.contract,
		nodes: compiled.compiled.nodes,
		edges: compiled.compiled.edges,
	};
	const graphId = "graph_webui_storage";
	const executionProfile = {
		rerun: "safe" as const,
		recovery: "restart" as const,
		reason: "The WebUI storage fixture is deterministic.",
	};
	ensureCaptainActorConversation(db, {
		actor_id: "actor_captain",
		conversation_id: STORAGE_CAPTAIN_CONVERSATION_ID,
		title: "Java HTTP server history",
		created_at: "2026-06-02T05:00:00.000Z",
	});
	const initialCommand = submitCommand(db, {
		client_command_id: "client_command_webui_storage_initial",
		command_type: "captain.send_message",
		conversation_id: STORAGE_CAPTAIN_CONVERSATION_ID,
		input: {
			text: "Storage-backed request accepted: build a small Java HTTP server with /hello and /health routes.",
		},
		server_ids: {
			command_id: "command_webui_storage_initial",
			input_item_id: "message_webui_storage_user",
		},
		now: "2026-06-02T05:00:02.000Z",
	});
	if (initialCommand.kind !== "accepted") {
		throw new Error(`Storage initial Command was ${initialCommand.kind}.`);
	}
	applyQueuedCommand(
		db,
		"command_webui_storage_initial",
		{ turn_id: STORAGE_CAPTAIN_TURN_ID },
		"2026-06-02T05:00:03.000Z",
	);
	startTurn(db, STORAGE_CAPTAIN_TURN_ID, "2026-06-02T05:00:03.000Z");
	for (const message of javaHttpServerHistoryMessages()) {
		await appendStorageHistoryMessage(db, message);
	}
	createGraphWithSnapshot(db, {
		graph_id: graphId,
		graph_snapshot_id: STORAGE_GRAPH_VERSION_ID,
		graph_json: {
			name: "Storage-backed WebUI validation graph",
			execution_profile: executionProfile,
			graph: graphPayload,
		},
		created_at: "2026-06-02T05:00:04.500Z",
	});
	createFlowRun(db, {
		flow_run_id: STORAGE_FLOW_RUN_ID,
		graph_snapshot_id: STORAGE_GRAPH_VERSION_ID,
		created_at: "2026-06-02T05:00:05.000Z",
	});
	markFlowRunRunning(db, STORAGE_FLOW_RUN_ID, "2026-06-02T05:00:05.100Z");
	createNodeRun(db, {
		node_run_id: STORAGE_NODE_RUN_ID,
		flow_run_id: STORAGE_FLOW_RUN_ID,
		graph_node_id: "ai_complete",
		status: "ready",
		created_at: "2026-06-02T05:00:06.000Z",
	});
	startNodeRun(db, STORAGE_NODE_RUN_ID, "2026-06-02T05:00:06.100Z");
	startToolInvocation(db, {
		tool_invocation_id: STORAGE_SHELL_INVOCATION_ID,
		tool_id: "tool:shell.exec",
		direct: {
			node_run_id: STORAGE_NODE_RUN_ID,
			input: {
				command:
					"javac src/main/java/example/Main.java && java -cp src/main/java example.Main",
				cwd: db.session.project_root,
			},
		},
		created_at: "2026-06-02T05:00:07.000Z",
	});
	const shellResult = {
		ok: true as const,
		summary: "Java HTTP server compile and smoke run completed",
		structured: {
			mode: "sync",
			command:
				"javac src/main/java/example/Main.java && java -cp src/main/java example.Main",
			stdout: "server listening on http://127.0.0.1:8080",
			stderr: "",
			stdout_preview: "server listening on http://127.0.0.1:8080",
			stderr_preview: "",
			exit_code: 0,
			duration_ms: 312,
		},
	};
	completeToolInvocation(db, {
		tool_invocation_id: STORAGE_SHELL_INVOCATION_ID,
		result: shellResult,
		outcome: "success",
		terminal_at: "2026-06-02T05:00:08.000Z",
	});
	// Settling a direct dependency returns the AINode attempt to ready. The
	// runtime must schedule that same attempt again before it may publish output.
	startNodeRun(db, STORAGE_NODE_RUN_ID, "2026-06-02T05:00:08.100Z");
	publishNodeResult(db, {
		node_result_id: "node_result_webui_storage_ai",
		node_run_id: STORAGE_NODE_RUN_ID,
		value: {
			kind: "text",
			text: "Java HTTP server plan, source file summary, and run commands are ready.",
		},
		created_at: "2026-06-02T05:00:09.000Z",
	});
	terminalizeFlowRun(db, {
		flow_run_id: STORAGE_FLOW_RUN_ID,
		status: "succeeded",
		terminal_at: "2026-06-02T05:00:10.000Z",
	});
}

export async function startStorageBackedWebUi(): Promise<{
	baseUrl: string;
	close: () => Promise<void>;
}> {
	const stateDir = await mkdtemp(
		join(RUN_OUTPUT_DIR, "nimblings-webui-storage-"),
	);
	const { db } = await openSessionDb({
		session_id: STORAGE_SESSION_ID,
		project_root: stateDir,
		state_dir: stateDir,
	});
	const serverPushBus = createInMemoryServerPushBus();
	let listener: AppServerNodeHttpListener | undefined;
	let vite: ViteDevServer | undefined;
	try {
		await seedStorageBackedSession(db);
		listener = await listenAppServerNodeHttpServer({
			sessionId: STORAGE_SESSION_ID,
			projectRoot: db.session.project_root,
			db,
			serverPushBus,
			// The production host always has one; the Teammate list reads it on every page.
			teammateRegistry: createTeammateRegistry(),
		} as AppServerContext);
		const viteRuntime = await startViteProxy(listener.url);
		vite = viteRuntime.server;
		await writeFile(
			join(EVIDENCE_DIR, `storage-runtime-${basename(stateDir)}.json`),
			JSON.stringify(
				{
					pid: process.pid,
					state_dir: stateDir,
					app_server_url: listener.url,
					web_url: viteRuntime.baseUrl,
					started_at: new Date().toISOString(),
				},
				null,
				2,
			),
		);
		return {
			baseUrl: viteRuntime.baseUrl,
			close: () =>
				closeStorageBackedWebUiRuntime({
					vite,
					listener,
					serverPushBus,
					db,
					stateDir,
				}),
		};
	} catch (error) {
		await closeStorageBackedWebUiRuntime({
			vite,
			listener,
			serverPushBus,
			db,
			stateDir,
		});
		throw error;
	}
}

export async function closeStorageBackedWebUiRuntime(input: {
	vite: ViteDevServer | undefined;
	listener: AppServerNodeHttpListener | undefined;
	serverPushBus: ServerPushBus;
	db: SessionDbHandle;
	stateDir: string;
}): Promise<void> {
	input.serverPushBus.closeSession(STORAGE_SESSION_ID);
	closeAllConnections(input.listener?.server);
	closeAllConnections(input.vite?.httpServer);
	await Promise.allSettled([
		input.listener?.close(),
		input.vite?.close(),
		closeSessionDb(input.db),
	]);
	await writeFile(
		join(
			EVIDENCE_DIR,
			`storage-runtime-${basename(input.stateDir)}-stopped.json`,
		),
		JSON.stringify(
			{
				pid: process.pid,
				state_dir: input.stateDir,
				app_server_url: input.listener?.url,
				app_server_closed: !input.listener?.server.listening,
				web_server_closed: !input.vite?.httpServer?.listening,
				stopped_at: new Date().toISOString(),
			},
			null,
			2,
		),
	);
	await rm(input.stateDir, { recursive: true, force: true });
}

export function closeAllConnections(server: unknown): void {
	const close = (server as { closeAllConnections?: () => void } | undefined)
		?.closeAllConnections;
	if (typeof close === "function") close.call(server);
}
