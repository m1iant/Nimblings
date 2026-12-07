import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import {
	materializeToolResult,
} from "../../../../storage/operations/toolResultCodec";
import {
	readNormalizedToolResultItemSync,
} from "../../../../storage/operations/toolResultItemReader";
import {
	TailBrowserHarness,
	TAIL_PROMPTS,
} from "../../../support/harnesses/uiAcceptanceTailBrowser";
import { testTime } from "../../../support/common/testTime";

let harness: TailBrowserHarness;
const placeholder = "Ask Captain anything, or describe a Graph you want";
const errors: string[] = [];
test.use({ actionTimeout: testTime(15_000), navigationTimeout: testTime(30_000) });
test.describe.configure({ timeout: testTime(180_000) });
test.beforeEach(() => {
	harness = new TailBrowserHarness();
	errors.length = 0;
	return harness.start();
});
test.afterEach(async ({ page }, info) => {
	try {
		if (info.status !== info.expectedStatus)
			await harness.capture(page, "failure");
		await harness.record("browser-errors", errors);
	} finally {
		await harness.stop();
	}
});
async function root(page: Page) {
	if (new URL(page.url()).searchParams.has("session"))
		await page.locator(".tab-kind-captain").click();
}
async function send(page: Page, text: string, result: string) {
	await root(page);
	await page.getByPlaceholder(placeholder).fill(text);
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText(result, { exact: true })).toBeVisible();
}
async function capture(page: Page, name: string) {
	const base = await harness.capture(page, name);
	expect(base.documentWidth, `${name}: document overflow`).toBeLessThanOrEqual(
		base.width + 1,
	);
	expect(base.overflowing, `${name}: panel overflow`).toEqual([]);
	const inner = await page.evaluate(() =>
		Array.from(
			document.querySelectorAll<HTMLElement>(
				".flow-results,.flow-output,.flow-output .message-markdown,.flow-output [data-streamdown=code-block-body],.flow-output pre",
			),
		)
			.filter((e) => e.getBoundingClientRect().width)
			.map((e) => ({
				class: e.className,
				client: e.clientWidth,
				scroll: e.scrollWidth,
				left: e.getBoundingClientRect().left,
				right: e.getBoundingClientRect().right,
				overflowX: getComputedStyle(e).overflowX,
			})),
	);
	await harness.record(`${name}-inner-metrics`, inner);
	expect(
		inner.filter(
			(e) =>
				e.scroll > e.client + 1 && !["auto", "scroll"].includes(e.overflowX),
		),
		`${name}: uncontained inner overflow`,
	).toEqual([]);
}
async function blankPoint(page: Page) {
	const point = await page.locator(".react-flow__pane").evaluate((pane) => {
		const box = pane.getBoundingClientRect();
		for (let x = box.right - 30; x > box.left + 30; x -= 60)
			for (let y = box.bottom - 30; y > box.top + 30; y -= 60)
				if (document.elementFromPoint(x, y) === pane) return { x, y };
		throw new Error("No actual empty Graph pane point");
	});
	return point;
}
async function clear(page: Page) {
	const point = await blankPoint(page);
	await page.mouse.click(point.x, point.y);
	await expect(
		page.locator(
			".graph-node.selected,.graph-edge.selected,.focus-dimmed,.focus-related,.graph-inspector",
		),
	).toHaveCount(0);
}

for (const theme of ["classic", "notebook"]) test(`closes older search, output, Agent and navigation acceptance against real runtime (${theme})`, async ({
	page,
	browser,
}) => {
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await harness.browserEvidence(browser);
	const mutations: string[] = [];
	page.on("request", (request) => {
		if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) mutations.push(`${request.method()} ${request.url()}`);
	});
	page.on("pageerror", (e) => errors.push(e.message));
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	await page.setViewportSize({ width: 1440, height: 960 });
	await page.goto(harness.url);
	await send(
		page,
		TAIL_PROMPTS.search,
		"Tail matching and empty searches completed.",
	);
	const sessionId = new URL(page.url()).searchParams.get("session");
	if (!sessionId) throw new Error("No accepted Session");
	const db = harness.host?.getSessionDb(sessionId);
	if (!db)
		throw new Error("No actual Session database for read-only provenance");
	const emptyRequest = harness.adapter.requests[2];
	const emptyResult = emptyRequest?.request.input.find((item) => {
		const args = item.tool_result?.toolArguments;
		return (
			args !== null &&
			typeof args === "object" &&
			!Array.isArray(args) &&
			args.query === "NO_SUCH_TAIL_MARKER"
		);
	})?.tool_result;
	expect(emptyResult?.modelText).toBe("");
	const searchOwners = db.sqlite
		.prepare(
			"SELECT * FROM tool_invocations WHERE tool_id = 'tool:search.grep'",
		)
		.all() as Array<{
		tool_invocation_id: string;
		result_item_id: string;
		source_model_call_id: string;
		source_tool_call_item_id: string;
	}>;
	expect(searchOwners).toHaveLength(2);
	const materialized = searchOwners.map((owner) => ({
		owner,
		result: materializeToolResult(
			db,
			readNormalizedToolResultItemSync(db, owner.result_item_id),
		),
	}));
	expect(
		materialized.filter(({ result }) => result.modelText === ""),
	).toHaveLength(1);
	const emptyOwner = materialized.find(({ result }) => result.modelText === "")?.owner;
	if (!emptyOwner) throw new Error("Missing normalized empty Search owner");
	const sourceCall = db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE item_id = ?").get(emptyOwner.source_tool_call_item_id) as { json_body: string };
	expect(JSON.parse(sourceCall.json_body).model_tool_call_id).toBe(emptyResult?.toolCallId);
	const followup = db.sqlite.prepare("SELECT turn_id, call_ordinal FROM model_calls WHERE model_call_id = ?").get(emptyRequest?.call?.model_call_id ?? "") as { turn_id: string; call_ordinal: number };
	const sourceModel = db.sqlite.prepare("SELECT turn_id, call_ordinal FROM model_calls WHERE model_call_id = ?").get(emptyOwner.source_model_call_id) as { turn_id: string; call_ordinal: number };
	expect(followup.turn_id).toBe(sourceModel.turn_id);
	expect(followup.call_ordinal).toBe(sourceModel.call_ordinal + 1);
	await harness.record("grep-lineage", {
		model_requests: harness.adapter.requests,
		materialized,
		source_call: JSON.parse(sourceCall.json_body), source_model: sourceModel, next_model: followup,
	});
	const grep = page
		.locator(".transcript-tool-row")
		.filter({ has: page.getByRole("button", { name: /^(?:Expand|Collapse) Search Grep$/ }) });
	await expect(grep).toHaveCount(2);
	await expect(grep.nth(1)).toContainText("Empty");
	await grep
		.first()
		.getByRole("button", { name: /^Expand / })
		.click();
	await expect(grep.first().getByTestId("search-result-record")).toHaveCount(5);
	await expect(grep.first().locator("mark.search-match")).toHaveCount(5);
	expect(
		await grep.first().locator("mark.search-match").allTextContents(),
	).toEqual(Array(5).fill("TAIL_MARKER"));
	await expect(
		grep.first().getByTestId("dropdown-omission-note"),
	).toContainText("25 records omitted");
	await capture(page, "01-grep-bounded-wide");
	await grep
		.first()
		.getByRole("button", { name: "Open detail", exact: true })
		.click();
	await expect(page.getByTestId("search-result-record")).toHaveCount(30);
	await expect(page.locator("mark.search-match")).toHaveCount(30);
	await harness.record(
		"grep-styles",
		await page
			.locator("mark.search-match")
			.first()
			.evaluate((e) => ({
				text: e.textContent,
				color: getComputedStyle(e).color,
				background: getComputedStyle(e).backgroundColor,
				box: e.getBoundingClientRect().toJSON(),
			})),
	);
	await capture(page, "02-grep-detail-wide");
	await send(page, TAIL_PROMPTS.agent, "Tail delegation completed.");
	const agentRow = page
		.locator(".transcript-tool-row")
		.filter({ hasText: "Inspect task-note.txt and report its real content." });
	await agentRow
		.getByRole("button", { name: "Open detail", exact: true })
		.click();
	await expect(
		page.getByText("Tail Agent inspected the real note.", { exact: true }),
	).toBeVisible();
	await expect(
		page.getByText("Tail matching and empty searches completed.", {
			exact: true,
		}),
	).toHaveCount(0);
	const actor = db.sqlite
		// agent.spawn without a target delegates to a Nimbling.
		.prepare("SELECT actor_id FROM actors WHERE actor_kind = 'nimbling'")
		.get() as { actor_id: string };
	const actorRead = await page.request.get(
		`${harness.url}/sessions/${encodeURIComponent(sessionId)}/elements/${encodeURIComponent(`actor:${actor.actor_id}`)}`,
	);
	expect(actorRead.ok()).toBe(true);
	const actorDto = await actorRead.json();
	expect(actorDto.body.actor.profile).toMatchObject({
		identity: "nimbling",
		teammate_status: "not_applicable",
		instruction_summary: "Inspect task-note.txt and report its real content.",
		capability_summary: [],
	});
	expect(actorDto.body.actor.profile.name_unavailable_reason).toBeTruthy();
	expect(
		actorDto.body.actor.profile.capability_unavailable_reason,
	).toBeTruthy();
	await harness.record("agent-authoritative-profile", actorDto);
	await capture(page, "03-agent-conversation-wide");
	await send(
		page,
		TAIL_PROMPTS.graph,
		"Long output acceptance Graph is ready.",
	);
	await send(page, TAIL_PROMPTS.other, "Other acceptance Graph is ready.");
	const longTree = page
		.locator(".tree-title")
		.filter({ hasText: "Long output acceptance Graph" })
		.first();
	const otherTree = page
		.locator(".tree-title")
		.filter({ hasText: "Other acceptance Graph" })
		.first();
	await longTree.click();
	await expect(page.getByTestId("graph-canvas")).toBeVisible();
	await page.getByRole("button", { name: "Run", exact: true }).click();
	await expect(page.locator(".graph-runtime-strip")).toContainText(
		"succeeded",
		{ timeout: testTime(25_000) },
	);
	const graphId = await page
		.locator(".graph-runtime-page")
		.getAttribute("data-graph-id");
	const versionId = await page
		.locator(".graph-runtime-page")
		.getAttribute("data-graph-version-id");
	await otherTree.click();
	await expect(page.locator(".tab-kind-graph")).toHaveCount(2);
	await root(page);
	await expect(page.locator(".captain-flow-runs")).toHaveCount(0);
	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	await page.locator(".flow-run-state-page .flow-output > summary").click();
	await expect(page.locator(".flow-run-state-page")).toContainText(
		"TAIL_OUTPUT_END",
	);
	await expect(page.locator(".flow-output .json-tree")).toBeVisible();
	await page
		.locator(".flow-output")
		.getByRole("button", { name: "View source" })
		.click();
	for (const width of [1440, 1000]) {
		await page.setViewportSize({ width, height: 900 });
		await page.locator(".flow-output").scrollIntoViewIfNeeded();
		await capture(page, `04-captain-output-${width}`);
		await expect(page.locator(".flow-output pre")).toContainText("long-output-segment-".repeat(120));
		await page.locator(".flow-output pre").scrollIntoViewIfNeeded();
		await capture(page, `04a-captain-output-json-${width}`);
	}
	await page.setViewportSize({ width: 1440, height: 960 });
	await page.getByRole("button", { name: "Open in Graph", exact: true }).click();
	await expect(page.locator(".graph-runtime-page")).toHaveAttribute(
		"data-graph-id",
		graphId ?? "",
	);
	await expect(page.locator(".graph-runtime-page")).toHaveAttribute(
		"data-graph-version-id",
		versionId ?? "",
	);
	await expect(page.locator(".tab-kind-graph")).toHaveCount(2);
	const node = page.locator('.react-flow__node[data-id="review_1"]');
	const nodeBox = await node.boundingBox();
	if (!nodeBox) throw new Error("No visible AINode for presentation drag");
	await page.mouse.move(
		nodeBox.x + nodeBox.width / 2,
		nodeBox.y + nodeBox.height / 2,
	);
	await page.mouse.down();
	await page.mouse.move(
		nodeBox.x + nodeBox.width / 2 + 35,
		nodeBox.y + nodeBox.height / 2 + 25,
		{ steps: 5 },
	);
	await page.mouse.up();
	const draggedPosition = await node.evaluate(
		(e) => (e as HTMLElement).style.transform,
	);
	await page.getByRole("button", { name: "zoom in" }).click();
	await page.waitForTimeout(250);
	const transform = await page
		.locator(".react-flow__viewport")
		.getAttribute("style");
	await node.click();
	await expect(node.locator(".graph-node.selected")).toBeVisible();
	await expect(page.locator(".graph-node.focus-related").first()).toBeVisible();
	await expect(page.locator(".graph-node.focus-dimmed").first()).toBeVisible();
	await expect(page.locator(".react-flow__viewport")).toHaveAttribute(
		"style",
		transform ?? "",
	);
	await capture(page, "05-graph-selection-wide");
	const point = await blankPoint(page);
	await page.mouse.move(point.x, point.y);
	await page.mouse.down();
	await page.mouse.move(point.x - 50, point.y - 30, { steps: 5 });
	await page.mouse.up();
	await expect(node.locator(".graph-node.selected")).toBeVisible();
	const panned = await page
		.locator(".react-flow__viewport")
		.getAttribute("style");
	await clear(page);
	await expect(page.locator(".react-flow__viewport")).toHaveAttribute(
		"style",
		panned ?? "",
	);
	expect(await node.evaluate((e) => (e as HTMLElement).style.transform)).toBe(
		draggedPosition,
	);
	await node.click();
	await clear(page);
	await page.waitForTimeout(300);
	await expect(page.locator(".graph-inspector")).toHaveCount(0);
	await page
		.locator(
			'[data-testid="rf__edge-review_1-result_1"] .react-flow__edge-interaction',
		)
		.click();
	await expect(page.locator(".graph-edge.selected")).toHaveCount(1);
	await clear(page);
	await harness.record(
		"cleared-browser-state",
		await page.evaluate(() =>
			Object.fromEntries(
				Object.entries(sessionStorage).filter(([key]) =>
					key.startsWith("nimblings.graph"),
				),
			),
		),
	);
	await page.reload();
	await expect(page.getByTestId("graph-canvas")).toBeVisible();
	await expect(
		page.locator(".graph-inspector,.focus-dimmed,.focus-related"),
	).toHaveCount(0);
	await capture(page, "06-cleared-reloaded-wide");
	await root(page);
	await page.locator('.tree-title[data-tree-kind="flow"]').first().click();
	// The FlowRun page shows each node visit as a chart segment; selecting it offers the
	// visit's own Conversation.
	await page.getByRole("button", { name: /^Review note: / }).first().click();
	await page.getByRole("region", { name: /^Step details:/ }).getByRole("button", { name: "Open conversation", exact: true }).click();

	// The FlowRun's AINode opens the exact Conversation that ran the review node.
	await expect(page.locator('.conversation-page[data-graph-node-id="review_1"]:visible')).toBeVisible();
	await expect(page.locator(".tab-kind-graph")).toHaveCount(2);
	await capture(page, "06a-flow-to-owning-ainode-wide");
	// Deduplicated navigation and MRU are entirely browser local.
	const mutationsBeforeTabs = mutations.length;
	await longTree.click();
	await otherTree.click();
	await page
		.getByRole("button", { name: "Close Other acceptance Graph", exact: true })
		.click();
	await expect(page.locator(".tab.active.tab-kind-graph")).toContainText(
		"Long output acceptance Graph",
	);
	await otherTree.click();
	await otherTree.click();
	await expect(page.locator(".tab-kind-graph")).toHaveCount(2);
	await page.locator(".tab.active [role=tab]").press("Home");
	await expect(page.locator(".tab.active.tab-kind-captain")).toBeVisible();
	await page.locator(".tab.active [role=tab]").press("End");
	await expect(page.locator(".tab.active.tab-kind-graph")).toContainText(
		"Other acceptance Graph",
	);
	await page.setViewportSize({ width: 720, height: 800 });
	const strip = await page
		.locator(".tab-strip")
		.evaluate((e) => ({
			client: e.clientWidth,
			scroll: e.scrollWidth,
			overflow: getComputedStyle(e).overflowX,
		}));
	expect(strip.scroll).toBeGreaterThan(strip.client);
	expect(strip.overflow).toBe("auto");
	await harness.record("tab-overflow", strip);
	await capture(page, "07-tabs-narrow");
	while (await page.locator(".tab:not(.tab-kind-captain) .tab-close").count())
		await page.locator(".tab:not(.tab-kind-captain) .tab-close").last().click();
	await expect(page.locator(".tab")).toHaveCount(1);
	await expect(page.locator(".tab.active.tab-kind-captain")).toBeVisible();
	await expect(page.locator(".tab-kind-captain .tab-close")).toHaveCount(0);
	expect(mutations.length).toBe(mutationsBeforeTabs);
	await harness.record("browser-mutations", { requests: mutations, tab_navigation_mutations: mutations.length - mutationsBeforeTabs });
	expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
	await harness.record("runtime-provenance", {
		session_id: sessionId,
		graph_id: graphId,
		graph_version_id: versionId,
		model_calls: db.sqlite.prepare("SELECT * FROM model_calls").all(),
		tools: db.sqlite.prepare("SELECT * FROM tool_invocations").all(),
		results: db.sqlite
			.prepare(
				"SELECT * FROM conversation_items WHERE item_kind = 'tool_result'",
			)
			.all(),
		turns: db.sqlite.prepare("SELECT * FROM turns").all(),
		flows: db.sqlite.prepare("SELECT * FROM flow_runs").all(),
		actors: db.sqlite.prepare("SELECT * FROM actors").all(),
	});
	expect(errors).toEqual([]);
	await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
});
