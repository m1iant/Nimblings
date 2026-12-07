import { describe, expect, it } from "vitest";

import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import {
	type AppServerContext,
	createConfiguredMcpAppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	type McpEventProvenance,
} from "../../../../../mcp";
import {
	type FixtureMcpServer,
	type FixtureMcpTool,
	createFixtureMcpClientFactory,
} from "../../../../support/fakes/mcpFixtureClient";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	ensureCaptainActorConversation,
	submitCommand,
} from "../../../../../storage";
import {
	appendManagedAsyncShellProcessRow,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { skillCatalogSnapshotFixture } from "../../../../support/harnesses/storageHarness";

const MESSAGE_SECRET_TAIL = "HTTP_ELEMENT_MESSAGE_SECRET_TAIL";
const LONG_MESSAGE = `${"Element pages should show bounded message previews. ".repeat(8)}${MESSAGE_SECRET_TAIL}`;
const MCP_RESOURCE_BODY_SECRET = "HTTP_ELEMENT_MCP_RESOURCE_BODY_SECRET";
const MCP_SCHEMA_SECRET = "HTTP_ELEMENT_MCP_SCHEMA_SECRET";

describe("server Node HTTP Element read routes", () => {
	it("serves navigation and normalized accepted user input without raw storage fields", async () => {
		const db = await openTempSessionDb();
		appendElementFixture(db);
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "http_element_shell",
			operationId: "operation_http_element_shell",
			processRef: "process_http_element_shell",
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
		} as unknown as AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);
		const rootElementId = "captain";
		const turnElementId =
			"conversation-turn:conversation_http_element:turn_http_element";
		const messageElementId = "message:message_http_element";
		const operationElementId = "operation:operation_http_element_shell";

		try {
			const tree = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/tree`,
			);
			expect(tree.statusCode).toBe(200);
			expect(tree.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				root_element_id: "captain",
			});
			const treeBody = tree.body as ElementTreeHttpBody;
			expect(flattenElements(treeBody.nodes)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						element_id: "captain",
						kind: "captain_agent",
						page_ref: expect.objectContaining({
							page_kind: "conversation",
						}),
					}),
					expect.objectContaining({
						element_id: turnElementId,
						kind: "conversation_turn",
						page_ref: expect.objectContaining({
							page_kind: "conversation_turn",
						}),
					}),
				]),
			);
			const serializedTree = JSON.stringify(tree.body);
			expect(serializedTree).not.toContain(MESSAGE_SECRET_TAIL);
			expect(serializedTree).not.toContain("content_text");
			expect(serializedTree).not.toContain("payload_json");

			const captainPage = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/${encodeURIComponent(
					rootElementId,
				)}`,
			);
			expect(captainPage.statusCode).toBe(200);
			expect(captainPage.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: rootElementId,
				page_kind: "captain_agent",
				body: {
					kind: "captain_agent",
					conversation_id: "conversation_http_element",
				},
			});
			const serializedCaptainPage = JSON.stringify(captainPage.body);
			// Captain navigation is compact; the exact Turn below owns the full input body.
			expect(serializedCaptainPage).not.toContain(MESSAGE_SECRET_TAIL);
			expect(serializedCaptainPage).not.toContain("content_text");
			expect(serializedCaptainPage).not.toContain("payload_json");
			expect(serializedCaptainPage).not.toContain(db.session.project_root);
			expect(serializedCaptainPage).not.toContain(db.session.db_path);

			const turnPage = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/${encodeURIComponent(
					turnElementId,
				)}`,
			);
			expect(turnPage.statusCode).toBe(200);
			expect(turnPage.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: turnElementId,
				page_kind: "conversation_turn",
				body: {
					status: "ok",
					kind: "conversation_turn",
					conversation_id: "conversation_http_element",
					turn_id: "turn_http_element",
				},
			});
			const serializedTurnPage = JSON.stringify(turnPage.body);
			expect(serializedTurnPage).toContain(MESSAGE_SECRET_TAIL);
			expect(serializedTurnPage).not.toContain("content_text");
			expect(serializedTurnPage).not.toContain("payload_json");
			expect(serializedTurnPage).not.toContain(db.session.project_root);
			expect(serializedTurnPage).not.toContain(db.session.db_path);

			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/${encodeURIComponent(
					messageElementId,
				)}`,
			);
			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: messageElementId,
				page_kind: "message",
				body: {
					status: "ok",
					kind: "accepted_message",
					message_id: "message_http_element",
					item_id: "message_http_element",
					body: {
						kind: "text",
						text: LONG_MESSAGE,
						truncated: false,
						max_chars: expect.any(Number),
					},
					command: {
						command_id: "command_http_element",
						command_type: "captain.send_message",
						command_status: "applied",
					},
					turn: {
						turn_id: "turn_http_element",
					},
				},
			});
			const pageBody = page.body as MessageElementPageHttpBody;
			expect(pageBody.body.body.text).toBe(LONG_MESSAGE);
			const serializedPage = JSON.stringify(page.body);
			expect(serializedPage).toContain(MESSAGE_SECRET_TAIL);
			expect(serializedPage).not.toContain("content_text");
			expect(serializedPage).not.toContain("payload_json");

			const operationPage = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/${encodeURIComponent(
					operationElementId,
				)}`,
			);
			expect(operationPage.statusCode).toBe(200);
			expect(operationPage.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: operationElementId,
				page_kind: "operation_detail",
				body: {
					status: "ok",
					detail_kind: "shell",
					view: {
						kind: "shell",
						tool_invocation_id: "operation_http_element_shell",
						tool_id: "tool:shell.exec",
						command: "java SimpleHttpServer",
						mode: "background",
						process_ref: "process_http_element_shell",
					},
				},
			});
			// The Parameters area shows each argument as the call wrote it (a path verbatim, per
			// tool-display.md); every other part of the page still keeps storage paths out.
			expect(JSON.stringify(operationPage.body)).toContain(JSON.stringify({ name: "cwd", value: db.session.project_root }));
			const serializedOperationPage = JSON.stringify(operationPage.body, (key, item) => (key === "parameters" ? undefined : item));
			expect(serializedOperationPage).not.toContain(db.session.project_root);
			expect(serializedOperationPage).not.toContain(db.session.db_path);
			expect(serializedOperationPage).not.toContain("input_json");
			expect(serializedOperationPage).not.toContain("result_json");
			expect(serializedOperationPage).not.toContain("readiness_json");
			expect(serializedOperationPage).not.toContain("async_lifecycle_json");
			expect(serializedOperationPage).not.toContain("payload_json");

			const missing = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/${encodeURIComponent(
					"message:missing_http_element",
				)}`,
			);
			expect(missing.statusCode).toBe(404);
			expect(missing.body).toMatchObject({
				status: "not_found",
				session_id: "session_app_server",
				element_id: "message:missing_http_element",
			});

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/elements/${encodeURIComponent(
					messageElementId,
				)}`,
			);
			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				element_id: messageElementId,
			});
		} finally {
			await listener.close();
		}
	});

	it("serves MCP runtime ElementPage through the real Node HTTP listener without raw resource bodies", async () => {
		const db = await openTempSessionDb();
		const context = await createElementMcpHttpContext(db);
		const listener = await listenAppServerNodeHttpServer(context);

		try {
			const tree = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/tree`,
			);
			expect(tree.statusCode).toBe(200);
			const treeBody = tree.body as ElementTreeHttpBody;
			expect(flattenElements(treeBody.nodes)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						element_id: "mcp-runtime",
						kind: "mcp_runtime_catalog",
						page_ref: expect.objectContaining({
							page_kind: "mcp_runtime_catalog",
						}),
					}),
				]),
			);
			const serializedTree = JSON.stringify(tree.body);
			expectElementMcpRuntimeRedacted(serializedTree, db);

			const page = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/mcp-runtime`,
			);
			expect(page.statusCode).toBe(200);
			expect(page.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: "mcp-runtime",
				page_kind: "mcp_runtime_catalog",
				body: {
					kind: "mcp_runtime_catalog",
					servers: [
						expect.objectContaining({
							server_id: "docs",
							state: "ready",
						}),
					],
					executable_tools: [
						expect.objectContaining({
							tool_id: "mcp:docs.summarize",
							input_schema: expect.objectContaining({
								value_kind: "object",
								keys: expect.arrayContaining(["properties", "type"]),
							}),
						}),
					],
					resources: [
						expect.objectContaining({
							server_id: "docs",
							uri: "docs://readme",
						}),
					],
				},
			});
			expectElementMcpRuntimeRedacted(JSON.stringify(page.body), db);

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/elements/mcp-runtime`,
			);
			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				element_id: "mcp-runtime",
			});
			expectElementMcpRuntimeRedacted(JSON.stringify(wrongSession.body), db);
		} finally {
			await listener.close();
		}
	});

	it("serves Skill catalog ElementPages through the real Node HTTP listener without Skill bodies", async () => {
		const db = await openTempSessionDb();
		const catalogId = "catalog_http_element_skill";
		const skillName = "release-planning";
		const skillId = `project_config_1:${skillName}`;
		const relativePath = "references/release plan: v1% done.md";
		const skillCatalog = skillCatalogSnapshotFixture({
			catalogId,
			skillName,
			description: "Use when planning release steps.",
			resources: {
				has_scripts: false,
				has_references: true,
				has_assets: false,
				has_openai_agent_metadata: false,
				entries: [
					{
						kind: "reference",
						relative_path: relativePath,
						size_bytes: 256,
					},
				],
			},
		});
		const context: AppServerContext = {
			sessionId: "session_app_server",
			projectRoot: db.session.project_root,
			db,
			readCurrentSkillCatalogSnapshot: () => skillCatalog,
		} as unknown as AppServerContext;
		const listener = await listenAppServerNodeHttpServer(context);
		const entryElementId = `skill-catalog-entry:${encodeURIComponent(
			catalogId,
		)}:${encodeURIComponent(skillId)}`;
		const resourceElementId = `skill-catalog-resource:${encodeURIComponent(
			catalogId,
		)}:${encodeURIComponent(skillId)}:${encodeURIComponent(relativePath)}`;

		try {
			const tree = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/tree`,
			);
			expect(tree.statusCode).toBe(200);
			const treeBody = tree.body as ElementTreeHttpBody;
			expect(flattenElements(treeBody.nodes)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						element_id: "skill-catalog",
						kind: "skill_catalog",
						page_ref: expect.objectContaining({ page_kind: "skill_catalog" }),
					}),
					expect.objectContaining({
						element_id: entryElementId,
						kind: "skill_catalog_entry",
						page_ref: expect.objectContaining({
							page_kind: "skill_catalog_entry",
						}),
					}),
					expect.objectContaining({
						element_id: resourceElementId,
						kind: "skill_catalog_resource",
						page_ref: expect.objectContaining({
							page_kind: "skill_catalog_resource",
						}),
					}),
				]),
			);
			expectSkillElementRedacted(JSON.stringify(tree.body), db);

			const catalogPage = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/skill-catalog`,
			);
			expect(catalogPage.statusCode).toBe(200);
			expect(catalogPage.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: "skill-catalog",
				page_kind: "skill_catalog",
				body: {
					kind: "skill_catalog",
					session_id: "session_app_server",
					catalog_id: catalogId,
					catalog_status: "active",
					entries: [
						expect.objectContaining({
							skill_id: skillId,
							skill_name: skillName,
							resource_hints: expect.objectContaining({
								has_references: true,
								resource_count: 1,
							}),
						}),
					],
				},
			});
			expectSkillElementRedacted(JSON.stringify(catalogPage.body), db);

			const entryPage = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/${encodeURIComponent(
					entryElementId,
				)}`,
			);
			expect(entryPage.statusCode).toBe(200);
			expect(entryPage.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: entryElementId,
				page_kind: "skill_catalog_entry",
				body: {
					kind: "skill_catalog_entry",
					session_id: "session_app_server",
					catalog_id: catalogId,
					skill_name: skillName,
					entry: {
						skill_id: skillId,
						resources: [
							expect.objectContaining({
								kind: "reference",
								relative_path: relativePath,
								size_bytes: 256,
							}),
						],
					},
				},
			});
			expectSkillElementRedacted(JSON.stringify(entryPage.body), db);

			const resourcePage = await fetchJson(
				`${listener.url}/sessions/session_app_server/elements/${encodeURIComponent(
					resourceElementId,
				)}`,
			);
			expect(resourcePage.statusCode).toBe(200);
			expect(resourcePage.body).toMatchObject({
				status: "ok",
				session_id: "session_app_server",
				element_id: resourceElementId,
				page_kind: "skill_catalog_resource",
				body: {
					kind: "skill_catalog_resource",
					session_id: "session_app_server",
					catalog_id: catalogId,
					skill_id: skillId,
					resource: {
						kind: "reference",
						relative_path: relativePath,
						size_bytes: 256,
					},
				},
			});
			expectSkillElementRedacted(JSON.stringify(resourcePage.body), db);

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/elements/${encodeURIComponent(
					resourceElementId,
				)}`,
			);
			expect(wrongSession.statusCode).toBe(404);
			expect(wrongSession.body).toMatchObject({
				status: "not_found",
				session_id: "session_other",
				element_id: resourceElementId,
			});
			expectSkillElementRedacted(JSON.stringify(wrongSession.body), db);
		} finally {
			await listener.close();
		}
	});
});

function appendElementFixture(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	ensureCaptainActorConversation(db, {
		actor_id: "actor_http_element",
		conversation_id: "conversation_http_element",
		title: "HTTP Element conversation",
		created_at: "2026-05-23T08:00:00.000Z",
	});
	const accepted = submitCommand(db, {
		client_command_id: "client_command_http_element",
		command_type: "captain.send_message",
		conversation_id: "conversation_http_element",
		input: { text: LONG_MESSAGE },
		server_ids: {
			command_id: "command_http_element",
			input_item_id: "message_http_element",
		},
		now: "2026-05-23T08:00:01.000Z",
	});
	if (accepted.kind !== "accepted") {
		throw new Error(`HTTP Element Command admission was ${accepted.kind}.`);
	}
	applyQueuedCommand(
		db,
		"command_http_element",
		{ turn_id: "turn_http_element" },
		"2026-05-23T08:00:02.000Z",
	);
}

function flattenElements(
	nodes: ElementTreeNodeHttpBody[],
): ElementTreeNodeHttpBody[] {
	return nodes.flatMap((node) => [
		node,
		...flattenElements(node.children ?? []),
	]);
}

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url);
	return {
		statusCode: response.status,
		body: await response.json(),
	};
}

async function createElementMcpHttpContext(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): Promise<AppServerContext> {
	const clock = createDeterministicClock({
		now: "2026-05-23T12:00:00.000Z",
		step_ms: 1,
	});
	return createConfiguredMcpAppServerContext({
		sessionId: "session_app_server",
		db,
		ids: createDeterministicIdSource("http-element-mcp"),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: new FakeProviderAdapter({ scripts: [] }),
		mcpServers: [{ server_id: "docs", transport: { kind: "stdio", command: "never-executed" } }],
		mcpClientFactory: createFixtureMcpClientFactory({
			servers: [fixtureElementMcpServer()],
		}),
		mcpStartProvenance: {
			actor_id: "actor_captain",
			operation_id: "operation_http_element_mcp_start",
		} as McpEventProvenance,
	});
}

function fixtureElementMcpServer(): FixtureMcpServer {
	return {
		server_id: "docs",
		display_name: "Docs fixture",
		tools: [summarizeElementMcpTool()],
		resources: [
			{
				uri: "docs://readme",
				name: "README",
				mime: "text/plain",
				metadata: { category: "docs", visibility: "public" },
				content: `Public MCP README. ${MCP_RESOURCE_BODY_SECRET}`,
			},
		],
	};
}

function summarizeElementMcpTool(): FixtureMcpTool {
	return {
		tool_name: "summarize",
		description: "Summarize configured docs.",
		input_schema: {
			type: "object",
			properties: {
				topic: { type: "string", description: MCP_SCHEMA_SECRET },
			},
			additionalProperties: false,
		},
		result: {
			ok: true,
			summary: "MCP docs summary is ready.",
		},
	};
}

function expectElementMcpRuntimeRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	expect(serialized).not.toContain(MCP_RESOURCE_BODY_SECRET);
	expect(serialized).not.toContain(MCP_SCHEMA_SECRET);
	expect(serialized).not.toContain(db.session.project_root);
	expect(serialized).not.toContain(db.session.db_path);
	expect(serialized).not.toContain("content");
	expect(serialized).not.toContain("input_schema_json");
	expect(serialized).not.toContain("metadata_json");
	expect(serialized).not.toContain("payload_json");
}

function expectSkillElementRedacted(
	serialized: string,
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): void {
	for (const forbidden of [
		"Visible Heading",
		"body_preview",
		"skill_md_path",
		"skill_dir",
		"/workspace/project",
		'"project_root"',
		'"config_path"',
		'"absolute_path"',
		"resources_json",
		"resource_hints_json",
		"active_skills",
		"all_manifests",
		db.session.project_root,
		db.session.db_path,
	]) {
		expect(serialized).not.toContain(forbidden);
	}
}

type ElementTreeHttpBody = {
	nodes: ElementTreeNodeHttpBody[];
};

type ElementTreeNodeHttpBody = {
	element_id: string;
	kind: string;
	page_ref?: unknown;
	children?: ElementTreeNodeHttpBody[];
};

type MessageElementPageHttpBody = {
	body: {
		body: {
			kind: "text";
			text: string;
			max_chars: number;
		};
	};
};
