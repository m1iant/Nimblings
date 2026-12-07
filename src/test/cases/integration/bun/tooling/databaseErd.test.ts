import { existsSync, readFileSync } from "node:fs";

import { chromium } from "@playwright/test";
import { beforeAll, describe, expect, it } from "vitest";

import {
	type DatabaseCatalog,
	EXPECTED_DATABASE_CATALOG_TOTALS,
	DatabaseCatalogResourceCleanupError,
	loadDatabaseCatalog,
	withDatabaseCatalog,
} from "../../../../../../scripts/databaseErdCatalog";
import {
	constraintTooltipForTable,
	DATABASE_ERD_PAGES,
	describeColumn,
} from "../../../../../../scripts/databaseErdModel";
import {
	assertDatabaseErdArtifactsCurrent,
	type GeneratedDatabaseErdArtifacts,
	generateDatabaseErdArtifacts,
} from "../../../../../../scripts/generateDatabaseDrawio";
import {
	createDatabaseErdPagePlan,
	DatabaseErdResourceCleanupError,
	type DatabaseErdViewerDriver,
	executeDatabaseErdPagePlan,
	withDatabaseErdResourceCleanup,
} from "../../../../../../scripts/openDatabaseErd";
import {
	DatabaseErdVerificationError,
	verifyDatabaseErdArtifacts,
} from "../../../../../../scripts/verifyDatabaseErd";
import { testTime } from "../../../../support/common/testTime";

type ArtifactPair = Pick<GeneratedDatabaseErdArtifacts, "drawio" | "preview">;

type CapturedPromise<T> =
	| { status: "fulfilled"; value: T }
	| { status: "rejected"; reason: unknown };

async function capturePromise<T>(
	promise: Promise<T>,
): Promise<CapturedPromise<T>> {
	try {
		return { status: "fulfilled", value: await promise };
	} catch (error) {
		return { status: "rejected", reason: error };
	}
}

function replaceOnce(source: string, before: string, after: string): string {
	const index = source.indexOf(before);
	if (index < 0) throw new Error(`Mutation fixture cannot find: ${before}`);
	return `${source.slice(0, index)}${after}${source.slice(index + before.length)}`;
}

function cellContaining(
	source: string,
	marker: string,
): { start: number; end: number; text: string } {
	const markerIndex = source.indexOf(marker);
	if (markerIndex < 0)
		throw new Error(`Mutation fixture cannot find cell marker: ${marker}`);
	const cellStart = source.lastIndexOf("<mxCell", markerIndex);
	const objectStart = source.lastIndexOf("<object", markerIndex);
	const start = Math.max(cellStart, objectStart);
	const openEnd = source.indexOf(">", markerIndex);
	if (start < 0 || openEnd < 0)
		throw new Error(`Mutation fixture cannot bound cell: ${marker}`);
	const selfClosing = source.slice(start, openEnd + 1).endsWith("/>");
	const tag = start === objectStart ? "object" : "mxCell";
	const close = `</${tag}>`;
	const end = selfClosing
		? openEnd + 1
		: source.indexOf(close, openEnd) + close.length;
	if (end < openEnd)
		throw new Error(`Mutation fixture cannot close cell: ${marker}`);
	return { start, end, text: source.slice(start, end) };
}

function independentlyParsedCheckEnum(
	table: DatabaseCatalog["tables"][number],
	columnName: string,
): string[] {
	const direct = table.checks.find((item) =>
		item.expression.trimStart().startsWith(`${columnName} IN (`),
	);
	if (!direct) return [];
	return [...direct.expression.matchAll(/'((?:''|[^'])*)'/gu)].map((match) =>
		(match[1] ?? "").replaceAll("''", "'"),
	);
}

function replaceCell(
	source: string,
	marker: string,
	mutate: (cell: string) => string,
): string {
	const bounded = cellContaining(source, marker);
	return `${source.slice(0, bounded.start)}${mutate(bounded.text)}${source.slice(bounded.end)}`;
}

function removeCell(source: string, marker: string): string {
	return replaceCell(source, marker, () => "");
}

function diagramPayload(source: string, pageId: string): string {
	const start = source.indexOf(`<diagram id="${pageId}"`);
	const end = source.indexOf("</diagram>", start);
	if (start < 0 || end < 0)
		throw new Error(`Mutation fixture cannot find diagram ${pageId}`);
	return source.slice(start, end + "</diagram>".length);
}

function mutateAttribute(cell: string, name: string, value: string): string {
	const expression = new RegExp(`${name}="[^"]*"`, "u");
	if (!expression.test(cell))
		throw new Error(`Mutation fixture cannot find attribute ${name}`);
	return cell.replace(expression, `${name}="${value}"`);
}

function expectVerificationIssue(
	catalog: DatabaseCatalog,
	artifacts: ArtifactPair,
	expectedCode: string,
): void {
	try {
		verifyDatabaseErdArtifacts({ catalog, ...artifacts });
		throw new Error("Expected database ER verification to fail");
	} catch (error) {
		expect(error).toBeInstanceOf(DatabaseErdVerificationError);
		const verification = error as DatabaseErdVerificationError;
		expect(verification.issues.map((issue) => issue.code)).toContain(
			expectedCode,
		);
	}
}

describe("database ER Fresh catalog lifecycle", () => {
	it("derives the exact assigned totals and stable catalog digest from real Fresh databases", async () => {
		const first = await loadDatabaseCatalog();
		const second = await loadDatabaseCatalog();
		expect(first.totals).toEqual(EXPECTED_DATABASE_CATALOG_TOTALS);
		expect(second.totals).toEqual(EXPECTED_DATABASE_CATALOG_TOTALS);
		expect(first.digest).toBe(second.digest);
		expect(first.integrity_check).toEqual(["ok"]);
		expect(first.foreign_key_check).toEqual([]);
		expect(first.foreign_keys).toHaveLength(99);
		expect(
			first.foreign_keys.flatMap((foreignKey) => foreignKey.endpoints),
		).toHaveLength(104);
	}, testTime(30_000));

	it("closes and removes the exact unique temporary root on success", async () => {
		let temporaryRoot = "";
		const digest = await withDatabaseCatalog((catalog) => catalog.digest, {
			on_temporary_root: (root) => (temporaryRoot = root),
		});
		expect(digest).toMatch(/^[0-9a-f]{64}$/u);
		expect(temporaryRoot).toContain("/nimblings-database-erd-");
		expect(existsSync(temporaryRoot)).toBe(false);
	}, testTime(30_000));

	it("closes and removes the exact unique temporary root when inspection consumer fails", async () => {
		let temporaryRoot = "";
		await expect(
			withDatabaseCatalog(
				() => {
					throw new Error("injected catalog consumer failure");
				},
				{ on_temporary_root: (root) => (temporaryRoot = root) },
			),
		).rejects.toThrow("injected catalog consumer failure");
		expect(temporaryRoot).toContain("/nimblings-database-erd-");
		expect(existsSync(temporaryRoot)).toBe(false);
	}, testTime(30_000));

	it("distinguishes a successful undefined catalog result from an undefined rejection", async () => {
		let successRoot = "";
		const success = await capturePromise(
			withDatabaseCatalog(() => undefined, {
				on_temporary_root: (root) => (successRoot = root),
			}),
		);
		expect(success).toEqual({ status: "fulfilled", value: undefined });
		expect(existsSync(successRoot)).toBe(false);

		let rejectionRoot = "";
		const rejection = await capturePromise(
			withDatabaseCatalog(() => Promise.reject(undefined), {
				on_temporary_root: (root) => (rejectionRoot = root),
			}),
		);
		expect(rejection).toEqual({ status: "rejected", reason: undefined });
		expect(existsSync(rejectionRoot)).toBe(false);
	}, testTime(30_000));

	it.each([
		{ name: "undefined", rejection: undefined },
		{ name: "null", rejection: null },
		{ name: "false", rejection: false },
		{ name: "string", rejection: "catalog string rejection" },
		{ name: "Error", rejection: new Error("catalog Error rejection") },
	])(
		"preserves the exact $name catalog consumer rejection",
		async ({ rejection }) => {
			let temporaryRoot = "";
			const outcome = await capturePromise(
				withDatabaseCatalog(() => Promise.reject(rejection), {
					on_temporary_root: (root) => (temporaryRoot = root),
				}),
			);
			expect(outcome).toEqual({ status: "rejected", reason: rejection });
			expect(existsSync(temporaryRoot)).toBe(false);
		},
		testTime(30_000),
	);

	const catalogCloseError = new Error("injected catalog close failure");
	const catalogRemovalError = new Error("injected catalog removal failure");
	it.each([
		{
			name: "undefined consumer rejection plus close failure",
			consumer: { status: "rejected", reason: undefined } as const,
			close_error: catalogCloseError,
			cleanupErrors: [catalogCloseError],
		},
		{
			name: "undefined consumer rejection plus removal failure",
			consumer: { status: "rejected", reason: undefined } as const,
			removal_error: catalogRemovalError,
			cleanupErrors: [catalogRemovalError],
		},
		{
			name: "undefined consumer rejection plus both cleanup failures",
			consumer: { status: "rejected", reason: undefined } as const,
			close_error: catalogCloseError,
			removal_error: catalogRemovalError,
			cleanupErrors: [catalogCloseError, catalogRemovalError],
		},
		{
			name: "close failure after an undefined success",
			consumer: { status: "fulfilled", value: undefined } as const,
			close_error: catalogCloseError,
			cleanupErrors: [catalogCloseError],
		},
		{
			name: "removal failure after an undefined success",
			consumer: { status: "fulfilled", value: undefined } as const,
			removal_error: catalogRemovalError,
			cleanupErrors: [catalogRemovalError],
		},
		{
			name: "both cleanup failures after an undefined success",
			consumer: { status: "fulfilled", value: undefined } as const,
			close_error: catalogCloseError,
			removal_error: catalogRemovalError,
			cleanupErrors: [catalogCloseError, catalogRemovalError],
		},
	])(
		"keeps catalog failure presence and cleanup order for $name",
		async (scenario) => {
			let temporaryRoot = "";
			const calls: string[] = [];
			const outcome = await capturePromise(
				withDatabaseCatalog(
					async () => {
						calls.push("consumer");
						if (scenario.consumer.status === "rejected")
							throw scenario.consumer.reason;
						return scenario.consumer.value;
					},
					{
						on_temporary_root: (root) => (temporaryRoot = root),
						testing_cleanup: {
							after_database_close: () => {
								calls.push("close-database");
								if (scenario.close_error) throw scenario.close_error;
							},
							after_temporary_root_removal: () => {
								calls.push("remove-root");
								if (scenario.removal_error) throw scenario.removal_error;
							},
						},
					},
				),
			);
			expect(calls).toEqual(["consumer", "close-database", "remove-root"]);
			expect(existsSync(temporaryRoot)).toBe(false);
			expect(outcome.status).toBe("rejected");
			if (outcome.status !== "rejected") return;
			const operationFailed = scenario.consumer.status === "rejected";
			if (!operationFailed && scenario.cleanupErrors.length === 1) {
				expect(outcome.reason).toBe(scenario.cleanupErrors[0]);
				return;
			}
			expect(outcome.reason).toBeInstanceOf(
				DatabaseCatalogResourceCleanupError,
			);
			const aggregate =
				outcome.reason as DatabaseCatalogResourceCleanupError;
			expect(aggregate.operationFailed).toBe(operationFailed);
			expect(aggregate.operationError).toBe(
				operationFailed ? scenario.consumer.reason : undefined,
			);
			expect(aggregate.cleanupErrors).toEqual(scenario.cleanupErrors);
			expect(aggregate.errors).toEqual(
				operationFailed
					? [scenario.consumer.reason, ...scenario.cleanupErrors]
					: scenario.cleanupErrors,
			);
			expect(aggregate.message).toBe(
				operationFailed
					? `Fresh catalog operation failed and cleanup also failed (${scenario.cleanupErrors.length} cleanup errors)`
					: `Fresh catalog cleanup failed (${scenario.cleanupErrors.length} errors)`,
			);
		},
		testTime(30_000),
	);
});

describe("database ER deterministic generation and adversarial verification", () => {
	let catalog: DatabaseCatalog;
	let generated: GeneratedDatabaseErdArtifacts;

	beforeAll(async () => {
		catalog = await loadDatabaseCatalog();
		generated = generateDatabaseErdArtifacts(catalog);
	}, testTime(30_000));

	it("accepts the complete ten-page generated candidate", () => {
		expect(verifyDatabaseErdArtifacts({ catalog, ...generated })).toMatchObject(
			{
				status: "verified",
				page_count: 10,
				table_count: 42,
				column_count: 309,
				foreign_key_constraints: 99,
				foreign_key_endpoints: 104,
				constraint_items: 547,
				logical_references: 12,
			},
		);
	});

	it("generates byte-identical draw.io and preview output twice", () => {
		const again = generateDatabaseErdArtifacts(catalog);
		expect(again.drawio).toBe(generated.drawio);
		expect(again.preview).toBe(generated.preview);
		expect(again.artifact_digest).toBe(generated.artifact_digest);
	});

	it("restores default and every explicit requested page after normalized traversal", async () => {
		const pageIds = DATABASE_ERD_PAGES.map((page) => page.id);
		for (const requested of [undefined, ...pageIds]) {
			const plan = createDatabaseErdPagePlan({
				drawio: generated.drawio,
				preview: generated.preview,
				requested_page: requested,
				inspect_all: true,
			});
			let active = plan.requested_page;
			const selections: string[] = [];
			const screenshots: { path: string; active: string }[] = [];
			const driver: DatabaseErdViewerDriver = {
				async select(pageId) {
					active = pageId;
					selections.push(pageId);
				},
				async assertNavigation(pageId) {
					expect(active).toBe(pageId);
				},
				async screenshot(path) {
					screenshots.push({ path, active });
				},
				async activePage() {
					return active;
				},
			};
			const inspected = await executeDatabaseErdPagePlan({
				driver,
				plan,
				screenshot_directory: "/tmp/caller-owned-erd-pages",
				screenshot_path: "/tmp/caller-owned-requested.png",
			});
			expect(inspected).toEqual(pageIds);
			expect(selections).toEqual([...pageIds, plan.requested_page]);
			expect(
				screenshots.slice(0, -1).map((item) => item.path.split("/").at(-1)),
			).toEqual(plan.page_screenshots.map((item) => item.file_name));
			expect(screenshots.at(-1)).toEqual({
				path: "/tmp/caller-owned-requested.png",
				active: plan.requested_page,
			});
		}
	});

	it("restores default and every explicit requested page in one real headless browser", async () => {
		const pageIds = DATABASE_ERD_PAGES.map((page) => page.id);
		const browser = await chromium.launch({ headless: true });
		try {
			const browserPage = await browser.newPage({
				viewport: { width: 1440, height: 900 },
			});
			await browserPage.setContent(generated.preview, {
				waitUntil: "domcontentloaded",
			});
			await browserPage.waitForFunction(
				() => document.documentElement.dataset.erdReady === "yes",
			);
			const tooltipOwners = await browserPage.evaluate((drawio) => {
				const document = new DOMParser().parseFromString(
					drawio,
					"application/xml",
				);
				return Array.from(
					document.querySelectorAll(
						'object[data-diagrams-net-value-node="constraint-summary"]',
					),
				).map((valueNode) => {
					const cells = Array.from(valueNode.children).filter(
						(child) => child.tagName === "mxCell",
					);
					const cell = cells[0];
					return {
						table: valueNode.getAttribute("data-constraint-summary-table"),
						is_element_value: valueNode.nodeType === Node.ELEMENT_NODE,
						tooltip_via_diagrams_net_contract:
							valueNode.nodeType === Node.ELEMENT_NODE
								? valueNode.getAttribute("tooltip")
								: null,
						cell_count: cells.length,
						cell_has_string_value: cell?.hasAttribute("value") ?? true,
						cell_has_bare_tooltip: cell?.hasAttribute("tooltip") ?? true,
					};
				});
			}, generated.drawio);
			expect(tooltipOwners).toHaveLength(catalog.tables.length);
			for (const table of catalog.tables)
				expect(
					tooltipOwners.find((owner) => owner.table === table.name),
				).toEqual({
					table: table.name,
					is_element_value: true,
					tooltip_via_diagrams_net_contract: constraintTooltipForTable(table),
					cell_count: 1,
					cell_has_string_value: false,
					cell_has_bare_tooltip: false,
				});
			let lastNavigation = { active: "missing", tabs: 0 };
			const driver: DatabaseErdViewerDriver = {
				async select(pageId) {
					lastNavigation = await browserPage.evaluate((expected) => {
						const tab = document.querySelector<HTMLElement>(
							`[data-page-target="${expected}"]`,
						);
						tab?.click();
						return {
							active:
								document.querySelector<HTMLElement>(".erd-page.active")?.dataset
									.pageId ?? "missing",
							tabs: document.querySelectorAll("[data-page-target]").length,
						};
					}, pageId);
				},
				async assertNavigation(pageId) {
					expect(lastNavigation).toEqual({
						active: pageId,
						tabs: pageIds.length,
					});
				},
				async screenshot() {
					throw new Error(
						"headless page-selection regression takes no screenshots",
					);
				},
				async activePage() {
					return browserPage.evaluate(
						() =>
							document.querySelector<HTMLElement>(".erd-page.active")?.dataset
								.pageId ?? "missing",
					);
				},
			};
			for (const requested of [undefined, ...pageIds]) {
				const plan = createDatabaseErdPagePlan({
					drawio: generated.drawio,
					preview: generated.preview,
					requested_page: requested,
					inspect_all: true,
				});
				expect(await executeDatabaseErdPagePlan({ driver, plan })).toEqual(
					pageIds,
				);
				expect(await driver.activePage()).toBe(plan.requested_page);
			}
		} finally {
			await browser.close();
		}
		expect(browser.isConnected()).toBe(false);
	}, testTime(60_000));

	it("closes the exact browser and listener when an injected screenshot fails", async () => {
		const plan = createDatabaseErdPagePlan({
			drawio: generated.drawio,
			preview: generated.preview,
			requested_page: DATABASE_ERD_PAGES[2]?.id,
			inspect_all: true,
		});
		let active = plan.requested_page;
		const cleanup: string[] = [];
		await expect(
			withDatabaseErdResourceCleanup({
				operation: () =>
					executeDatabaseErdPagePlan({
						driver: {
							async select(pageId) {
								active = pageId;
							},
							async assertNavigation() {},
							async screenshot() {
								throw new Error("injected opener screenshot failure");
							},
							async activePage() {
								return active;
							},
						},
						plan,
						screenshot_directory: "/tmp/caller-owned-injected-failure",
					}),
				close_browser: async () => {
					cleanup.push("browser:fake-browser-01");
				},
				stop_listener: () => cleanup.push("listener:127.0.0.1:fake-port-01"),
			}),
		).rejects.toThrow("injected opener screenshot failure");
		expect(cleanup).toEqual([
			"browser:fake-browser-01",
			"listener:127.0.0.1:fake-port-01",
		]);
	});

	const cleanupOperationError = new Error("injected ER operation failure");
	const cleanupBrowserError = new Error("injected ER browser-close failure");
	const cleanupListenerError = new Error("injected ER listener-stop failure");
	const cleanupCases = [
		{
			name: "undefined success",
			operation: { status: "fulfilled", value: undefined } as const,
		},
		{
			name: "undefined rejection only",
			operation: { status: "rejected", reason: undefined } as const,
		},
		{
			name: "null rejection only",
			operation: { status: "rejected", reason: null } as const,
		},
		{
			name: "false rejection only",
			operation: { status: "rejected", reason: false } as const,
		},
		{
			name: "string rejection only",
			operation: {
				status: "rejected",
				reason: "operation string rejection",
			} as const,
		},
		{
			name: "Error rejection only",
			operation: {
				status: "rejected",
				reason: cleanupOperationError,
			} as const,
		},
		{
			name: "undefined rejection plus browser failure",
			operation: { status: "rejected", reason: undefined } as const,
			browser_error: cleanupBrowserError,
		},
		{
			name: "undefined rejection plus listener failure",
			operation: { status: "rejected", reason: undefined } as const,
			listener_error: cleanupListenerError,
		},
		{
			name: "undefined rejection plus both cleanup failures",
			operation: { status: "rejected", reason: undefined } as const,
			browser_error: cleanupBrowserError,
			listener_error: cleanupListenerError,
		},
		{
			name: "browser failure after undefined success",
			operation: { status: "fulfilled", value: undefined } as const,
			browser_error: cleanupBrowserError,
		},
		{
			name: "listener failure after undefined success",
			operation: { status: "fulfilled", value: undefined } as const,
			listener_error: cleanupListenerError,
		},
		{
			name: "both cleanup failures after undefined success",
			operation: { status: "fulfilled", value: undefined } as const,
			browser_error: cleanupBrowserError,
			listener_error: cleanupListenerError,
		},
		{
			name: "Error rejection plus both cleanup failures",
			operation: {
				status: "rejected",
				reason: cleanupOperationError,
			} as const,
			browser_error: cleanupBrowserError,
			listener_error: cleanupListenerError,
		},
	];

	it.each(cleanupCases)(
		"attempts browser and listener cleanup after $name",
		async (scenario) => {
			const calls: string[] = [];
			const outcome = await capturePromise(
				withDatabaseErdResourceCleanup({
					operation: async () => {
						calls.push("operation");
						if (scenario.operation.status === "rejected")
							throw scenario.operation.reason;
						return scenario.operation.value;
					},
					close_browser: async () => {
						calls.push("close-browser");
						if (scenario.browser_error) throw scenario.browser_error;
					},
					stop_listener: () => {
						calls.push("stop-listener");
						if (scenario.listener_error) throw scenario.listener_error;
					},
				}),
			);
			expect(calls).toEqual(["operation", "close-browser", "stop-listener"]);

			const operationFailed = scenario.operation.status === "rejected";
			const cleanupErrors = [
				scenario.browser_error,
				scenario.listener_error,
			].filter((error): error is Error => error !== undefined);
			if (!operationFailed && cleanupErrors.length === 0) {
				expect(outcome).toEqual({
					status: "fulfilled",
					value: scenario.operation.value,
				});
				return;
			}
			expect(outcome.status).toBe("rejected");
			if (outcome.status !== "rejected") return;
			if (operationFailed && cleanupErrors.length === 0) {
				expect(outcome.reason).toBe(scenario.operation.reason);
				return;
			}
			if (!operationFailed && cleanupErrors.length === 1) {
				expect(outcome.reason).toBe(cleanupErrors[0]);
				return;
			}
			expect(outcome.reason).toBeInstanceOf(DatabaseErdResourceCleanupError);
			const aggregate = outcome.reason as DatabaseErdResourceCleanupError;
			expect(aggregate.operationFailed).toBe(operationFailed);
			expect(aggregate.operationError).toBe(
				operationFailed ? scenario.operation.reason : undefined,
			);
			expect(aggregate.cleanupErrors).toEqual(cleanupErrors);
			expect(aggregate.errors).toEqual(
				operationFailed
					? [scenario.operation.reason, ...cleanupErrors]
					: cleanupErrors,
			);
			expect(aggregate.message).toBe(
				operationFailed
					? `Database ER operation failed and cleanup also failed (${cleanupErrors.length} cleanup errors)`
					: `Database ER cleanup failed (${cleanupErrors.length} errors)`,
			);
		},
	);

	it("renders scoped uniqueness, composite PKs, timestamp boundaries, and repeated entities without ambiguity", () => {
		const queueScope = cellContaining(
			generated.drawio,
			'id="p_core-command-event__t_commands__c_queue_scope"',
		).text;
		const eventSubject = cellContaining(
			generated.drawio,
			'id="p_core-command-event__t_events__c_subject_id"',
		).text;
		const flowVariableParent = cellContaining(
			generated.drawio,
			'id="p_graph-flow__t_flow_variables__c_flow_run_id"',
		).text;
		const flowVariableName = cellContaining(
			generated.drawio,
			'id="p_graph-flow__t_flow_variables__c_variable_name"',
		).text;
		const createdAt = cellContaining(
			generated.drawio,
			'id="p_core-command-event__t_commands__c_created_at"',
		).text;
		const commandId = cellContaining(
			generated.drawio,
			'id="p_core-command-event__t_commands__c_command_id"',
		).text;
		const repeatedOperation = cellContaining(
			generated.drawio,
			'id="p_operation-model-tool-input__t_operations"',
		).text;
		const centeredTurns = cellContaining(
			generated.drawio,
			'id="p_conversation-agent__t_turns"',
		).text;
		const artifactJunction = cellContaining(
			generated.drawio,
			'id="p_execution-artifact__t_artifact_links"',
		).text;
		const leftArtifactOwner = cellContaining(
			generated.drawio,
			'id="p_execution-artifact__stub_conversation_items"',
		).text;
		const rightArtifact = cellContaining(
			generated.drawio,
			'id="p_execution-artifact__t_artifacts"',
		).text;
		const graphFlowPage = diagramPayload(generated.drawio, "graph-flow");
		const graphFlowColumns = [
			...graphFlowPage.matchAll(
				/<mxCell\b(?=[^>]*data-entity-kind="full")(?=[^>]*data-layout-column="([012])")[^>]*>/gu,
			),
		].map((match) => match[1]);
		expect(queueScope).toContain('data-field-badges="UQ composite"');
		expect(queueScope).not.toContain('data-field-badges="UQ"');
		expect(eventSubject).toContain("UQ partial");
		expect(flowVariableParent).toContain("PK1");
		expect(flowVariableName).toContain("PK2");
		expect(createdAt).toContain("the row was first persisted");
		expect(createdAt).not.toContain("NULL means");
		expect(commandId).not.toContain("composite primary key");
		expect(repeatedOperation).toContain('data-entity-role="cross-page-repeat"');
		expect(repeatedOperation).toContain("Repeated entity across pages / connectors only");
		expect(centeredTurns).toContain('data-layout-column="1"');
		expect(artifactJunction).toContain('data-entity-role="junction"');
		expect(artifactJunction).toContain('data-layout-column="1"');
		expect(artifactJunction).toContain("Association / junction table");
		expect(leftArtifactOwner).toContain('data-layout-column="0"');
		expect(rightArtifact).toContain('data-layout-column="2"');
		expect(new Set(graphFlowColumns)).toEqual(new Set(["0", "1", "2"]));
	});

	it("renders complete reachable constraints, truthful comments, row-pinned relationships, and print safety", () => {
		const nodeResults = cellContaining(
			generated.drawio,
			'id="p_graph-flow__t_node_results"',
		).text;
		const valueKind = cellContaining(
			generated.drawio,
			'id="p_graph-flow__t_node_results__c_value_kind"',
		).text;
		const conversationOwner = cellContaining(
			generated.drawio,
			'id="p_conversation-agent__t_conversations__c_owner_discriminator"',
		).text;
		const conversationTitle = cellContaining(
			generated.drawio,
			'id="p_conversation-agent__t_conversations__c_title"',
		).text;
		const turnActor = cellContaining(
			generated.drawio,
			'id="p_conversation-agent__t_turns__c_actor_discriminator"',
		).text;
		const constraintSummary = cellContaining(
			generated.drawio,
			'id="p_constraint-catalog__summary_commands"',
		).text;
		const hiddenTrigger = cellContaining(
			generated.drawio,
			'data-catalog-kind="trigger"',
		).text;
		const physical = cellContaining(
			generated.drawio,
			'data-relation-kind="physical"',
		).text;
		expect(nodeResults).toContain("text, json or artifact");
		expect(nodeResults).toContain("ArtifactLink");
		expect(valueKind).toContain("Complete three-way branch");
		expect(valueKind).toContain("artifact");
		expect(conversationOwner).toContain("strict XOR");
		expect(turnActor).toContain("strict XOR");
		expect(conversationTitle).toContain("TEXT NOT NULL");
		expect(constraintSummary).toContain("Hover this row for every exact table constraint");
		expect(constraintSummary).toContain("tooltip=");
		expect(hiddenTrigger).toContain("data-invariant-class=");
		expect(hiddenTrigger).not.toContain(" tooltip=");
		expect(physical).toContain('data-visible-label="0"');
		expect(physical).toContain('data-edge-code="P');
		expect(physical).not.toContain('data-label-width="');
		expect(physical).not.toContain('as="offset"');
		expect(generated.preview).toContain("@media print{");
		expect(generated.preview).toContain("Repeated entity across pages / connectors only");
		expect(generated.preview).toContain("artifact leaves both inline bodies NULL");
	});

	it("uses one supported diagrams.net value node per table and page-local root identities", () => {
		expect(
			generated.drawio.split(
				'data-diagrams-net-value-node="constraint-summary"',
			).length - 1,
		).toBe(catalog.tables.length);
		let cursor = 0;
		let hasBareTooltip = false;
		while (!hasBareTooltip) {
			const start = generated.drawio.indexOf("<mxCell", cursor);
			if (start < 0) break;
			const end = generated.drawio.indexOf(">", start);
			if (end < 0) throw new Error("Generated mxCell opening tag is unclosed");
			hasBareTooltip = generated.drawio
				.slice(start, end)
				.includes(' tooltip="');
			cursor = end + 1;
		}
		expect(hasBareTooltip).toBe(false);
		for (const page of DATABASE_ERD_PAGES) {
			const payload = diagramPayload(generated.drawio, page.id);
			expect(payload.split('<mxCell id="0"').length - 1).toBe(1);
			expect(payload.split('<mxCell id="1"').length - 1).toBe(1);
		}
	});

	it("derives every outcome, lifecycle, and status explanation from independent Fresh enum and nullability facts", () => {
		const audited: string[] = [];
		for (const table of catalog.tables) {
			for (const column of table.columns) {
				if (
					column.name !== "outcome" &&
					column.name !== "lifecycle" &&
					!column.name.includes("status")
				)
					continue;
				const enumValues = independentlyParsedCheckEnum(table, column.name);
				expect(
					enumValues,
					`${table.name}.${column.name} direct Fresh enum`,
				).not.toHaveLength(0);
				const comment = describeColumn(table, column);
				for (const value of enumValues)
					expect(
						comment,
						`${table.name}.${column.name} includes ${value}`,
					).toContain(value);
				expect(comment).not.toContain("usually NULL while nonterminal");
				if (column.not_null) expect(comment).toContain("does not allow NULL");
				else expect(comment).toContain("Nullable");
				audited.push(`${table.name}.${column.name}`);
			}
		}
		expect(audited).toEqual([
			"actors.lifecycle",
			"commands.status",
			"flow_runs.status",
			"guard_checks.outcome",
			"guard_policy_decisions.outcome",
			"input_requests.status",
			"node_runs.status",
			"operations.operation_status",
			"operations.outcome",
			"reminders.outcome",
			"turns.status",
		]);
		const operations = catalog.tables.find(
			(table) => table.name === "operations",
		);
		const outcome = operations?.columns.find(
			(column) => column.name === "outcome",
		);
		if (!operations || !outcome)
			throw new Error("Fresh catalog lacks operations.outcome");
		const operationOutcome = describeColumn(operations, outcome);
		expect(operationOutcome).toContain("starting/running requires NULL");
		expect(operationOutcome).toContain("finished accepts all seven values");
		expect(operationOutcome).toContain(
			"crashed permits only failure|interrupted|unknown",
		);
	});

	it("derives non-enum outcome fallback prose only from actual nullability", () => {
		const controls = [
			{
				table_name: "guard_policy_decisions",
				expected_not_null: true,
				expected_comment: "Required business outcome value; this column does not allow NULL.",
			},
			{
				table_name: "operations",
				expected_not_null: false,
				expected_comment: "Optional business outcome value; this column allows NULL.",
			},
		] as const;
		for (const control of controls) {
			const table = catalog.tables.find(
				(candidate) => candidate.name === control.table_name,
			);
			const outcome = table?.columns.find(
				(candidate) => candidate.name === "outcome",
			);
			if (!table || !outcome)
				throw new Error(`${control.table_name}.outcome is missing`);
			const directEnum = table.checks.find((check) =>
				check.expression.trimStart().startsWith("outcome IN ("),
			);
			if (!directEnum)
				throw new Error(`${control.table_name}.outcome lacks its Fresh enum`);
			const synthetic = {
				...table,
				checks: table.checks.filter((check) => check !== directEnum),
			};
			expect(synthetic.checks).toHaveLength(table.checks.length - 1);
			expect(outcome.not_null).toBe(control.expected_not_null);
			const comment = describeColumn(synthetic, outcome);
			expect(comment).toBe(control.expected_comment);
			expect(comment).not.toMatch(/terminal|nonterminal|allowed|denied|success/iu);
			if (outcome.not_null) expect(comment).not.toContain("this column allows NULL");
			else expect(comment).not.toContain("does not allow NULL");
		}
	});

	it("keeps non-enum status and lifecycle fallbacks neutral and nullability-derived", () => {
		const controls = [
			{
				table_name: "commands",
				column_name: "status",
				noun: "state",
				removed_checks: 9,
				removed_triggers: 9,
			},
			{
				table_name: "actors",
				column_name: "lifecycle",
				noun: "lifecycle state",
				removed_checks: 2,
				removed_triggers: 1,
			},
		] as const;
		for (const control of controls) {
			const table = catalog.tables.find(
				(candidate) => candidate.name === control.table_name,
			);
			const column = table?.columns.find(
				(candidate) => candidate.name === control.column_name,
			);
			if (!table || !column)
				throw new Error(
					`${control.table_name}.${control.column_name} is missing`,
				);
			const columnMention = new RegExp(`\\b${control.column_name}\\b`, "u");
			const vocabulary = independentlyParsedCheckEnum(
				table,
				control.column_name,
			);
			const removedChecks = table.checks.filter((check) =>
				columnMention.test(check.expression),
			);
			const removedTriggers = table.triggers.filter((trigger) =>
				columnMention.test(trigger.sql),
			);
			expect(vocabulary).not.toHaveLength(0);
			expect(removedChecks).toHaveLength(control.removed_checks);
			expect(removedTriggers).toHaveLength(control.removed_triggers);

			const unrelatedCheck = {
				ordinal: 1_000_000,
				expression: "synthetic_unrelated_flag IN ('kept')",
			};
			const unrelatedTrigger = {
				name: `synthetic_unrelated_${control.table_name}_trigger`,
				sql: `CREATE TRIGGER synthetic_unrelated_${control.table_name}_trigger AFTER UPDATE OF synthetic_unrelated_flag ON ${control.table_name} BEGIN SELECT 1; END`,
			};
			const syntheticTable = {
				...table,
				checks: [
					...table.checks.filter(
						(check) => !columnMention.test(check.expression),
					),
					unrelatedCheck,
				],
				triggers: [
					...table.triggers.filter(
						(trigger) => !columnMention.test(trigger.sql),
					),
					unrelatedTrigger,
				],
			};
			expect(
				syntheticTable.checks.filter((check) =>
					columnMention.test(check.expression),
				),
			).toEqual([]);
			expect(
				syntheticTable.triggers.filter((trigger) =>
					columnMention.test(trigger.sql),
				),
			).toEqual([]);
			expect(syntheticTable.checks).toContain(unrelatedCheck);
			expect(syntheticTable.triggers).toContain(unrelatedTrigger);

			for (const notNull of [true, false]) {
				const syntheticColumn = { ...column, not_null: notNull };
				const comment = describeColumn(syntheticTable, syntheticColumn);
				expect(comment).toBe(
					notNull
						? `Required ${control.noun} value; this column does not allow NULL.`
						: `Optional ${control.noun} value; this column allows NULL.`,
				);
				expect(comment).not.toMatch(
					/CHECK|Trigger|enum|terminal|nonterminal|runtime|migration|transition/iu,
				);
				for (const value of vocabulary) expect(comment).not.toContain(value);
				if (notNull) expect(comment).not.toContain("this column allows NULL");
				else expect(comment).not.toContain("does not allow NULL");
			}
		}
	});

	it("rejects stale generated output", () => {
		expect(() =>
			assertDatabaseErdArtifactsCurrent(
				{
					drawio: `${generated.drawio}\n<!-- stale -->`,
					preview: generated.preview,
				},
				generated,
			),
		).toThrow("stale");
	});

	const mutations: {
		name: string;
		code: string;
		mutate: (artifacts: ArtifactPair) => ArtifactPair;
	}[] = [
		{
			name: "nested dangling-parent mxCell outside the allowed page-root grammar",
			code: "A22_DANGLING_REFERENCE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_overview__page_note"',
					(cell) =>
						cell.replace(
							"</mxCell>",
							'<mxCell id="rogue-nested-dangling" parent="missing-parent"/></mxCell>',
						),
				),
			}),
		},
		{
			name: "nested mxCell reusing a page-local identity",
			code: "A22_DUPLICATE_ID",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_overview__page_note"',
					(cell) =>
						cell.replace(
							"</mxCell>",
							'<mxCell id="1" parent="p_overview__page_note"/></mxCell>',
						),
				),
			}),
		},
		{
			name: "second mxGeometry child in one cell",
			code: "A22_CELL_GRAMMAR",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_overview__page_note"',
					(cell) =>
						cell.replace(
							"</mxCell>",
							'<mxGeometry x="1" y="1" width="1" height="1" as="geometry"/></mxCell>',
						),
				),
			}),
		},
		{
			name: "unauthenticated visible draw.io vertex",
			code: "A22_DRAWIO_CLOSED_WORLD",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(
					artifacts.drawio,
					"</root>",
					'<mxCell id="rogue-visible" value="INVENTED VISIBLE LIE" style="fontSize=12;" vertex="1" parent="1" data-font-size="12"><mxGeometry x="200" y="200" width="200" height="80" as="geometry"/></mxCell></root>',
				),
			}),
		},
		{
			name: "forged overview domain while metadata remains true",
			code: "A22_DRAWIO_CLOSED_WORLD",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-domain="Core / Recovery"',
					(cell) => mutateAttribute(cell, "value", "INVENTED DOMAIN"),
				),
			}),
		},
		{
			name: "forged visible constraint summary count",
			code: "A22_DRAWIO_CLOSED_WORLD",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-constraint-summary-table="commands"',
					(cell) => cell.replace(/\d+ IDX/u, "999 IDX"),
				),
			}),
		},
		{
			name: "forged visible draw.io SQLite type note",
			code: "A22_DRAWIO_CLOSED_WORLD",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(artifacts.drawio, 'data-type-note="1"', (cell) =>
					mutateAttribute(cell, "value", "INVENTED TYPE NOTE"),
				),
			}),
		},
		{
			name: "forged visible draw.io FK-group heading",
			code: "A22_DRAWIO_CLOSED_WORLD",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-fk-group-page="core-command-event"',
					(cell) => mutateAttribute(cell, "value", "INVENTED FK GROUP"),
				),
			}),
		},
		{
			name: "forged visible draw.io logical-source heading",
			code: "A22_DRAWIO_CLOSED_WORLD",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-logical-source-table="storage_metadata"',
					(cell) => mutateAttribute(cell, "value", "INVENTED LOGICAL SOURCE"),
				),
			}),
		},
		{
			name: "arbitrary visible preview element",
			code: "A16_PREVIEW_CLOSED_WORLD",
			mutate: (artifacts) => ({
				...artifacts,
				preview: replaceOnce(
					artifacts.preview,
					"</section>",
					"<div>INVENTED PREVIEW LIE</div></section>",
				),
			}),
		},
		{
			name: "forged visible preview SQLite type note",
			code: "A16_PREVIEW_CLOSED_WORLD",
			mutate: (artifacts) => ({
				...artifacts,
				preview: replaceOnce(
					artifacts.preview,
					"<b>SQLite type mapping</b>",
					"<b>INVENTED TYPE NOTE</b>",
				),
			}),
		},
		{
			name: "shrunken entity parent clipping authenticated child rows",
			code: "A16_PARENT_CLIPPING",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_storage_metadata"',
					(cell) => cell.replace(/height="\d+"/u, 'height="80"'),
				),
			}),
		},
		{
			name: "hidden required draw.io field",
			code: "A14_REQUIRED_VISIBILITY",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_storage_metadata__c_session_id"',
					(cell) => replaceOnce(cell, ' vertex="1"', ' vertex="1" visible="0"'),
				),
			}),
		},
		{
			name: "CSS-hidden required preview field",
			code: "A16_PREVIEW_CLOSED_WORLD",
			mutate: (artifacts) => ({
				...artifacts,
				preview: replaceOnce(
					artifacts.preview,
					'<tr data-field-table="storage_metadata" data-field-name="session_id"',
					'<tr style="display:none" data-field-table="storage_metadata" data-field-name="session_id"',
				),
			}),
		},
		{
			name: "missing physical FK endpoint",
			code: "A05_FK_SET",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: removeCell(artifacts.drawio, 'data-relation-kind="physical"'),
			}),
		},
		{
			name: "invented physical FK",
			code: "A05_FK_SET",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => mutateAttribute(cell, "data-fk-key", "invented_fk"),
				),
			}),
		},
		{
			name: "reversed FK source and target metadata",
			code: "A05_FK_TUPLE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => {
						const source = /data-source-table="([^"]+)"/u.exec(cell)?.[1] ?? "";
						const target = /data-target-table="([^"]+)"/u.exec(cell)?.[1] ?? "";
						return mutateAttribute(
							mutateAttribute(cell, "data-source-table", target),
							"data-target-table",
							source,
						);
					},
				),
			}),
		},
		{
			name: "duplicate FK endpoint edge",
			code: "A22_DUPLICATE_ID",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => `${cell}${cell}`,
				),
			}),
		},
		{
			name: "split composite FK identity",
			code: "A05_FK_SET",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(artifacts.drawio, 'data-fk-sequence="1"', (cell) =>
					mutateAttribute(cell, "data-fk-key", "invented_composite_member"),
				),
			}),
		},
		{
			name: "wrong FK source column",
			code: "A05_FK_TUPLE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) =>
						mutateAttribute(cell, "data-source-column", "invented_column"),
				),
			}),
		},
		{
			name: "wrong FK target column",
			code: "A05_FK_TUPLE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) =>
						mutateAttribute(
							cell,
							"data-target-column",
							"invented_target_column",
						),
				),
			}),
		},
		{
			name: "behavioral duplicate FK endpoint with a fresh cell ID",
			code: "A05_COMPOSITE_IDENTITY",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) =>
						`${cell}${mutateAttribute(cell, "id", "fresh_behavioral_duplicate_fk_endpoint")}`,
				),
			}),
		},
		{
			name: "two physical constraints merged under one identity",
			code: "A05_FK_SET",
			mutate: (artifacts) => {
				const keys = [
					...artifacts.drawio.matchAll(
						/data-relation-kind="physical" data-fk-key="([^"]+)"/gu,
					),
				]
					.map((match) => match[1] ?? "")
					.filter((key, index, all) => key && all.indexOf(key) === index);
				if (!keys[0] || !keys[1])
					throw new Error("Mutation fixture needs two FK identities");
				return {
					...artifacts,
					drawio: replaceCell(
						artifacts.drawio,
						`data-fk-key="${keys[1]}"`,
						(cell) => mutateAttribute(cell, "data-fk-key", keys[0] ?? ""),
					),
				};
			},
		},
		{
			name: "wrong FK cardinality",
			code: "A06_FK_BEHAVIOR",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => mutateAttribute(cell, "data-parent-max", "invented"),
				),
			}),
		},
		{
			name: "invented cascade action",
			code: "A06_FK_BEHAVIOR",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => mutateAttribute(cell, "data-on-delete", "CASCADE"),
				),
			}),
		},
		{
			name: "FK connected to a table header",
			code: "A13_ROW_ENDPOINT",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => {
						const source = /source="([^"]+)"/u.exec(cell)?.[1] ?? "";
						return mutateAttribute(
							cell,
							"source",
							source.replace(/__c_[^_]+(?:_[^_]+)*$/u, ""),
						);
					},
				),
			}),
		},
		{
			name: "wrong explicit row port constraint",
			code: "A13_PORT_CONSTRAINT",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => {
						const port = /data-source-port-x="([01])"/u.exec(cell)?.[1];
						if (!port)
							throw new Error("Mutation fixture cannot find source port");
						return replaceOnce(
							cell,
							`exitX=${port};`,
							`exitX=${port === "0" ? "1" : "0"};`,
						);
					},
				),
			}),
		},
		{
			name: "missing current column",
			code: "A03_COLUMN_SET_ORDER",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: removeCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_failure_code"',
				),
			}),
		},
		{
			name: "invented current column",
			code: "A03_COLUMN_SET_ORDER",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_failure_code"',
					(cell) => mutateAttribute(cell, "data-field-name", "invented_column"),
				),
			}),
		},
		{
			name: "duplicate current field row with a fresh cell ID",
			code: "A03_COLUMN_SET_ORDER",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_failure_code"',
					(cell) =>
						`${cell}${mutateAttribute(cell, "id", "fresh_duplicate_field_row")}`,
				),
			}),
		},
		{
			name: "reordered current columns",
			code: "A03_COLUMN_SET_ORDER",
			mutate: (artifacts) => {
				const first = replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_command_id"',
					(cell) => replaceOnce(cell, 'y="78"', 'y="114"'),
				);
				return {
					...artifacts,
					drawio: replaceCell(
						first,
						'id="p_core-command-event__t_commands__c_client_command_id"',
						(cell) => replaceOnce(cell, 'y="114"', 'y="78"'),
					),
				};
			},
		},
		{
			name: "wrong current column type",
			code: "A04_COLUMN_TRUTH",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_command_id"',
					(cell) => mutateAttribute(cell, "data-field-type", "INTEGER"),
				),
			}),
		},
		{
			name: "wrong nullability",
			code: "A04_COLUMN_TRUTH",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_command_id"',
					(cell) => mutateAttribute(cell, "data-field-not-null", "0"),
				),
			}),
		},
		{
			name: "wrong default",
			code: "A04_COLUMN_TRUTH",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-field-default="0"',
					(cell) => mutateAttribute(cell, "data-field-default", "1"),
				),
			}),
		},
		{
			name: "wrong PK ordinal",
			code: "A04_COLUMN_TRUTH",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_command_id"',
					(cell) => mutateAttribute(cell, "data-field-pk", "0"),
				),
			}),
		},
		{
			name: "placeholder field explanation",
			code: "A17_FIELD_COMMENT",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_command_id"',
					(cell) =>
						mutateAttribute(
							cell,
							"data-field-comment",
							"commands field command_id business value.",
						),
				),
			}),
		},
		{
			name: "single-column UQ badge invented for a composite unique member",
			code: "A07_FIELD_BADGE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_queue_scope"',
					(cell) => mutateAttribute(cell, "data-field-badges", "UQ"),
				),
			}),
		},
		{
			name: "repeated Operation rendered as a second normalized fact",
			code: "A11_ENTITY_ROLE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_operation-model-tool-input__t_operations"',
					(cell) => mutateAttribute(cell, "data-entity-role", "normalized"),
				),
			}),
		},
		{
			name: "mutated index truth",
			code: "A08_CONSTRAINT_TRUTH",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-catalog-kind="index"',
					(cell) => mutateAttribute(cell, "data-index-unique", "invented"),
				),
			}),
		},
		{
			name: "mutated CHECK truth",
			code: "A08_CONSTRAINT_TRUTH",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-catalog-kind="check"',
					(cell) => mutateAttribute(cell, "data-expression", "1 = 1"),
				),
			}),
		},
		{
			name: "mutated default truth",
			code: "A08_CONSTRAINT_TRUTH",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-catalog-kind="default"',
					(cell) => mutateAttribute(cell, "data-default-sql", "invented"),
				),
			}),
		},
		{
			name: "mutated trigger SQL",
			code: "A08_CONSTRAINT_TRUTH",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-catalog-kind="trigger"',
					(cell) => mutateAttribute(cell, "data-sql", "invented"),
				),
			}),
		},
		{
			name: "missing index catalog identity",
			code: "A08_CONSTRAINT_SET",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: removeCell(artifacts.drawio, 'data-catalog-kind="index"'),
			}),
		},
		{
			name: "visible constraint owner tooltip omits exact index facts",
			code: "A08_HUMAN_CONSTRAINT_REACHABILITY",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-constraint-summary-table="commands"',
					(cell) => replaceOnce(cell, "origin=", "origin=INVENTED-"),
				),
			}),
		},
		{
			name: "trigger invariant class differs from its timing and event",
			code: "A08_CONSTRAINT_TRUTH",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-catalog-kind="trigger"',
					(cell) =>
						mutateAttribute(
							cell,
							"data-invariant-class",
							"invented business promise",
						),
				),
			}),
		},
		{
			name: "logical reference drawn as physical",
			code: "A10_LOGICAL_SET",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="logical"',
					(cell) => mutateAttribute(cell, "data-relation-kind", "physical"),
				),
			}),
		},
		{
			name: "physical FK drawn as logical",
			code: "A05_FK_SET",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => mutateAttribute(cell, "data-relation-kind", "logical"),
				),
			}),
		},
		{
			name: "malformed diagram payload",
			code: "A22_XML_PARSE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(artifacts.drawio, "</root>", ""),
			}),
		},
		{
			name: "dangling parent reference",
			code: "A22_DANGLING_REFERENCE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(
					artifacts.drawio,
					"</root>",
					'<mxCell id="rogue-dangling-parent" parent="missing-parent"/></root>',
				),
			}),
		},
		{
			name: "mxCell without an identity",
			code: "A22_MISSING_ID",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_overview__page_note"',
					(cell) => cell.replace(/\sid="[^"]+"/u, ""),
				),
			}),
		},
		{
			name: "dangling source reference",
			code: "A22_DANGLING_REFERENCE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => mutateAttribute(cell, "source", "missing-source-cell"),
				),
			}),
		},
		{
			name: "mxCell parent cycle",
			code: "A22_PARENT_CYCLE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(
					artifacts.drawio,
					"</root>",
					'<mxCell id="cycle-a" parent="cycle-b"/><mxCell id="cycle-b" parent="cycle-a"/></root>',
				),
			}),
		},
		{
			name: "second mxGraphModel payload",
			code: "A22_PAYLOAD",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(
					artifacts.drawio,
					"</diagram>",
					'<mxGraphModel><root><mxCell id="second-root"/></root></mxGraphModel></diagram>',
				),
			}),
		},
		{
			name: "unknown named XML entity",
			code: "A22_XML_PARSE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(
					artifacts.drawio,
					"Nimblings database",
					"Nimblings &bogus; database",
				),
			}),
		},
		{
			name: "duplicate XML attribute",
			code: "A22_XML_PARSE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(
					artifacts.drawio,
					'compressed="false"',
					'compressed="false" compressed="false"',
				),
			}),
		},
		{
			name: "forged visible draw.io field with true metadata retained",
			code: "A02_VISIBLE_FIELD",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_storage_metadata__c_session_id"',
					(cell) =>
						replaceOnce(
							cell,
							"&gt;session_id&lt;",
							"&gt;INVENTED VISIBLE FIELD&lt;",
						),
				),
			}),
		},
		{
			name: "two-thousand-teammate physical relationship label",
			code: "A15_VISIBLE_FK_LABEL",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => mutateAttribute(cell, "value", "X".repeat(2_000)),
				),
			}),
		},
		{
			name: "forged visible preview field with true data tag retained",
			code: "A02_VISIBLE_PREVIEW_FIELD",
			mutate: (artifacts) => ({
				...artifacts,
				preview: replaceOnce(
					artifacts.preview,
					"<code>session_id</code>",
					"<code>invented_visible_field</code>",
				),
			}),
		},
		{
			name: "duplicate stable cell ID",
			code: "A22_DUPLICATE_ID",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(
					artifacts.drawio,
					'id="p_overview__page_note"',
					'id="1"',
				),
			}),
		},
		{
			name: "unknown page identity",
			code: "A11_PAGE_IDS",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(
					artifacts.drawio,
					'<diagram id="overview"',
					'<diagram id="invented"',
				),
			}),
		},
		{
			name: "junction table no longer sits between its related entities",
			code: "A16_JUNCTION_LAYOUT",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_execution-artifact__t_artifact_links"',
					(cell) => mutateAttribute(cell, "data-layout-column", "0"),
				),
			}),
		},
		{
			name: "cross-column relationship exits through an outer field port",
			code: "A12_INWARD_PORTS",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-fk-key="graph_snapshots(graph_id) -&gt; graphs(graph_id)"',
					(cell) => mutateAttribute(cell, "data-source-port-x", "1"),
				),
			}),
		},
		{
			name: "route through an unrelated table",
			code: "A12_ROUTE_INTERSECTION",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-fk-key="commands(applied_turn_id) -&gt; turns(turn_id)"',
					(cell) => {
						const route = /data-route="([^"]+)"/u.exec(cell)?.[1] ?? "";
						const lane = route.split(";")[1]?.split(",")[0] ?? "";
						return mutateAttribute(
							cell,
							"data-route",
							route.replaceAll(`${lane},`, "2860,"),
						).replaceAll(`x="${lane}"`, 'x="2860"');
					},
				),
			}),
		},
		{
			name: "actual waypoint disagrees with declared route",
			code: "A12_WAYPOINT_GEOMETRY",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) =>
						cell.replace(/(<Array as="points"><mxPoint x=")[^"]+/u, "$1123"),
				),
			}),
		},
		{
			name: "hidden FK edge code disagrees with its normalized relationship",
			code: "A15_VISIBLE_FK_LABEL",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'data-relation-kind="physical"',
					(cell) => mutateAttribute(cell, "data-edge-code", "WRONG"),
				),
			}),
		},
		{
			name: "clipped page content",
			code: "A16_CLIPPING",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_overview__sqlite_type_note"',
					(cell) => replaceOnce(cell, 'x="120"', 'x="0"'),
				),
			}),
		},
		{
			name: "overlapping page boxes",
			code: "A15_BOX_OVERLAP",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_overview__sqlite_type_note"',
					(cell) => cell.replace(/y="[0-9]+"/u, 'y="250"'),
				),
			}),
		},
		{
			name: "unreadable font metadata",
			code: "A17_FONT_SIZE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceOnce(
					artifacts.drawio,
					'data-font-size="12"',
					'data-font-size="8"',
				),
			}),
		},
		{
			name: "nested visible field typography below twelve pixels",
			code: "A17_NESTED_FONT_SIZE",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: replaceCell(
					artifacts.drawio,
					'id="p_core-command-event__t_commands__c_command_id"',
					(cell) => replaceOnce(cell, "font-size:12px", "font-size:11px"),
				),
			}),
		},
		{
			name: "preview missing fixed navigation",
			code: "A25_PREVIEW_NAVIGATION",
			mutate: (artifacts) => ({
				...artifacts,
				preview: replaceOnce(
					artifacts.preview,
					".erd-tabs{position:fixed",
					".erd-tabs{position:static",
				),
			}),
		},
		{
			name: "preview missing a current field",
			code: "A03_PREVIEW_FIELD",
			mutate: (artifacts) => ({
				...artifacts,
				preview: replaceOnce(
					artifacts.preview,
					'data-field-name="command_id"',
					'data-field-name="stale_id"',
				),
			}),
		},
		{
			name: "preview loses its print-safe overlay and page contract",
			code: "A16_PREVIEW_PRINT",
			mutate: (artifacts) => ({
				...artifacts,
				preview: replaceOnce(
					artifacts.preview,
					"@media print{",
					"@media screen{",
				),
			}),
		},
		{
			name: "preview repeated Operation loses its visible continuation cue",
			code: "A02_VISIBLE_PREVIEW_TABLE",
			mutate: (artifacts) => ({
				...artifacts,
				preview: replaceOnce(
					artifacts.preview,
					"Repeated entity across pages / connectors only",
					"Ordinary normalized entity",
				),
			}),
		},
		{
			name: "preview carries stale full trigger SQL",
			code: "A08_VISIBLE_PREVIEW_CONSTRAINT",
			mutate: (artifacts) => ({
				...artifacts,
				preview: replaceOnce(
					artifacts.preview,
					"[TRIGGER] name=",
					"[TRIGGER] name=MUTATED_",
				),
			}),
		},
		{
			name: "draw.io catalog digest is stale",
			code: "A01_CATALOG_DIGEST",
			mutate: (artifacts) => ({
				...artifacts,
				drawio: artifacts.drawio.replace(
					/data-catalog-digest="[0-9a-f]+"/u,
					'data-catalog-digest="stale"',
				),
			}),
		},
	];

	it.each(mutations)("rejects $name", ({ code, mutate }) => {
		expectVerificationIssue(catalog, mutate(generated), code);
	});
});
