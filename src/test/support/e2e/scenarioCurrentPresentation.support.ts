import { expect, type Locator, type Page } from "@playwright/test";
import type { ConversationPageReadDTO, FlowRunPageDTO, OperationDetailDTO } from "../../../server";
import type { JsonValue } from "../../../core";
import { flowRunOutputBodyPlan, flowRunOutputSummaryTitle, splitFlowRunOutput } from "../../../webUI/flowRuns/flowRunPresentation";

/** Read through earlier steps/notice-only Turns to a target, or all expected user inputs. */
export async function loadScenarioCaptainHistory(page: Page, expectedUsers: number, target?: Locator) {
	const history = page.locator(".conversation-page .conversation-history-viewport");
	const users = history.locator(".conversation-turn.user");
	const readWindow = () => history.locator("[data-item-id], [data-tool-invocation-id], .conversation-earlier-steps").evaluateAll(rows => rows.map(row =>
		row.getAttribute("data-item-id") ?? row.getAttribute("data-tool-invocation-id") ?? row.textContent));
	await expect(history).toBeVisible();
	while (target ? await target.count() === 0 : await users.count() < expectedUsers) {
		const before = await readWindow();
		await history.hover();
		const geometry = await history.evaluate(element => ({ top: element.scrollTop, height: element.scrollHeight, viewport: element.clientHeight }));
		// A page containing only hidden steps can leave us at zero. Move off the
		// edge first so the next upward wheel emits another real scroll event.
		if (geometry.top < 1 && geometry.height > geometry.viewport) {
			await page.mouse.wheel(0, 200);
			await expect.poll(() => history.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
		}
		await page.mouse.wheel(0, -Math.max(1000, geometry.height * 2));
		await expect.poll(readWindow, { message: "Scrolling Captain history must advance the actual items or earlier-step cursor" }).not.toEqual(before);
	}
	if (target) await expect(target).toHaveCount(1);
	else await expect(users).toHaveCount(expectedUsers);
}

export async function readScenarioFlow(
	page: Page,
	baseUrl: string,
	sessionId: string,
	flowRunId: string,
) {
	const response = await page.request.get(
		`${baseUrl}/sessions/${encodeURIComponent(sessionId)}/flow-runs/${encodeURIComponent(flowRunId)}`,
	);
	expect(response.ok()).toBe(true);
	const flowRun = (await response.json()) as FlowRunPageDTO;
	expect(flowRun.status).toBe("ok");
	expect(flowRun.flow_run_id).toBe(flowRunId);
	expect(flowRun.session_id).toBe(sessionId);
	return flowRun;
}

/**
 * The compact target each Captain tool row renders, read from the Captain conversation page DTO (the
 * row's own data source): for a Graph Inspect that is the inspected graph's name on success, or
 * "<view> · <graph id>" when the read failed. Keyed by tool invocation id.
 */
export async function readScenarioCaptainToolTargets(page: Page, baseUrl: string, sessionId: string): Promise<Map<string, string>> {
	const session = `${baseUrl}/sessions/${encodeURIComponent(sessionId)}`;
	// The Captain element page names the Captain Conversation; its rows come from that Conversation's page.
	const element = await page.request.get(`${session}/elements/captain`);
	expect(element.ok(), "Captain element page").toBe(true);
	const captainPage = (await element.json()) as { status: string; body?: { kind?: string; conversation_id?: string } };
	const conversationId = captainPage.status === "ok" && captainPage.body?.kind === "captain_agent" ? captainPage.body.conversation_id : undefined;
	if (!conversationId) throw new Error("Captain element names no Conversation.");
	const targets = new Map<string, string>();
	// Read every actual Turn, the way the transcript loads older Turns on scroll.
	let beforeTurnOrdinal: number | undefined;
	do {
		const query = beforeTurnOrdinal === undefined ? "paging=actual" : `paging=actual&before_turn_ordinal=${beforeTurnOrdinal}`;
		const response = await page.request.get(`${session}/conversations/${encodeURIComponent(conversationId)}?${query}`);
		expect(response.ok(), "Captain conversation page").toBe(true);
		const body = (await response.json()) as ConversationPageReadDTO;
		if (body.status !== "ok" || body.kind !== "conversation") throw new Error("Captain Conversation page is unavailable.");
		for (const turn of body.recent_turns) for (const item of turn.items) {
			const tool = item.tool;
			if (tool?.operation?.compact_target) targets.set(tool.tool_invocation_id, tool.operation.compact_target);
		}
		if (body.has_older_turns && body.next_before_turn_ordinal === undefined) throw new Error("Captain Conversation page has older Turns but no cursor.");
		beforeTurnOrdinal = body.has_older_turns ? body.next_before_turn_ordinal : undefined;
	} while (beforeTurnOrdinal !== undefined);
	return targets;
}

/** Match the business lifecycle UI to the actual persisted presentation facts. */
export async function assertScenarioFlowPresentation(
	page: Page,
	flowRun: FlowRunPageDTO,
) {
	const presentation = flowRun.presentation;
	if (!presentation)
		throw new Error("The actual FlowRun lacks its presentation.");
	expect(flowRun.flow_status).toBe("succeeded");
	const panel = page.locator(".flow-run-state-page");
	await expect(panel.locator(".page-header h2")).toHaveText(
		`${presentation.graph_name} · FlowRun ${presentation.run_index}`,
	);
	await expect(panel.locator(".page-header .state-chip")).toHaveText(
		presentation.reached_end?.of_several ? `Ended: ${presentation.reached_end.label}` : "Execution completed",
	);
	await expect(panel.locator(".flow-event-history, .timeline-row")).toHaveCount(
		0,
	);
	// The timeline replaced the Progress table: every visit has bars, and its details open from them.
	await expect(panel.getByRole("region", { name: "Run timeline" })).toBeVisible();
	expect(presentation.visits.length).toBeGreaterThan(0);
	const fit = panel.getByRole("button", { name: "Fit the whole FlowRun", exact: true });
	if (await fit.isEnabled()) await fit.click();
	const charted = await panel
		.locator(".flow-chart-seg[data-visit-id]")
		.evaluateAll((bars) => [...new Set(bars.map((bar) => bar.getAttribute("data-visit-id")))]);
	expect(charted).toEqual(expect.arrayContaining(presentation.visits.filter((visit) => visit.attempts.some((attempt) => attempt.started_at)).map((visit) => visit.visit_id)));
	const eventSeqs: number[] = [];
	for (const visit of presentation.visits) {
		const bar = panel.locator(`.flow-chart-seg[data-visit-id="${visit.visit_id}"]`);
		if (!(await bar.count())) continue;
		await bar.last().click();
		const row = panel.locator(`.flow-step-detail[data-visit-id="${visit.visit_id}"]`);
		await expect(row.locator(".flow-step-title")).toContainText(visit.label);
		await expect(
			row.getByRole("button", { name: /^(Open (this attempt's )?conversation|Open operation|Show in Graph)$/ }).first(),
		).toBeEnabled();
		const more = row.getByRole("button", { name: /^Show \d+ more attempts$/ });
		if (await more.count()) await more.click();
		const dots = row.locator(".flow-attempt-dot");
		expect(
			await dots.evaluateAll((elements) => [
				...new Set(
					elements.map((element) => element.getAttribute("data-node-run-id")),
				),
			]),
		).toEqual(visit.attempts.map((attempt) => attempt.node_run_id));
		for (const attempt of visit.attempts) {
			expect(
				flowRun.nodes.some(
					(node) =>
						node.node_run_id === attempt.node_run_id &&
						node.graph_node_id === visit.graph_node_id,
				),
			).toBe(true);
			const lifecycle = attempt.lifecycle ?? [];
			const seqs = lifecycle.flatMap((step) =>
				step.event_seq === undefined ? [] : [step.event_seq],
			);
			expect(seqs.every((seq) => Number.isSafeInteger(seq) && seq > 0)).toBe(
				true,
			);
			expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
			eventSeqs.push(...seqs);
			const shown = await dots.evaluateAll(
				(elements, id) =>
					elements
						.filter(
							(element) => element.getAttribute("data-node-run-id") === id,
						)
						.map((element) => element.getAttribute("data-lifecycle-status")),
				attempt.node_run_id,
			);
			expect(shown.length).toBeGreaterThan(0);
			for (const status of shown)
				expect(
					lifecycle.length
						? lifecycle.map((step) => step.status)
						: [attempt.status],
				).toContain(status);
			expect(shown.at(-1)).toBe(lifecycle.at(-1)?.status ?? attempt.status);
		}
	}
	// Tool waits may be folded in the UI; their immutable event coordinates remain
	// in the lifecycle DTO and must stay stable when revisiting an earlier run.
	const causalSeqs = [...new Set(eventSeqs)].sort((a, b) => a - b);
	expect(causalSeqs.length).toBeGreaterThan(5);
	await expect(panel.locator(".flow-output")).toHaveCount(
		presentation.outputs.length,
	);
	const outputs = presentation.outputs;
	for (const [index, output] of outputs.entries()) {
		const source = presentation.visits.flatMap(visit => visit.attempts.map(attempt => ({ visit, attempt })))
			.find(({ attempt }) => attempt.output?.node_result_id === output.source_node_result_id);
		const nodeKind = source?.visit.node_kind;
		const article = panel.locator(".flow-output").nth(index);
		const summary = article.locator(":scope > summary");
		// Several outputs get an ordinal; identical labels are told apart by a content clue. The
		// expected title comes from the product's own pure rule, so the DOM is checked against it exactly.
		await expect(summary).toHaveText(`${flowRunOutputSummaryTitle(outputs, index)}${output.truncated ? " · Partial preview" : ""}`);
		await summary.click();
		await expect(article).toHaveAttribute("open", "");
		const isJson = output.value_kind === "json";
		if (output.truncated) {
			await expect(article.getByRole("note")).toContainText("Additional output is outside this preview.");
			const excerpt = article.locator("pre.result-excerpt");
			await expect(excerpt).toBeVisible();
			await expect.poll(() => excerpt.textContent()).toBe(output.text);
			const readFull = article.getByRole("button", { name: "Read full output", exact: true });
			if (output.content_url) {
				// The complete text comes from a real content read and replaces the preview. The same
				// content is read here, so the rendering is checked against the whole text, not the preview.
				const origin = new URL(page.url()).origin;
				const response = await page.request.get(`${origin}${output.content_url}`);
				expect(response.ok(), `content read ${output.content_url}`).toBe(true);
				const fullText = await response.text();
				expect(fullText.startsWith(output.text), "preview is a prefix of the whole output").toBe(true);
				await readFull.click();
				await expect(excerpt).toHaveCount(0);
				await expect(article.getByRole("alert")).toHaveCount(0);
				await expect(summary).toHaveText(flowRunOutputSummaryTitle(outputs, index));
				await assertFlowOutputBody(article, fullText, isJson, nodeKind);
			} else await expect(readFull).toHaveCount(0);
		} else if (output.text) await assertFlowOutputBody(article, output.text, isJson, nodeKind);
		else await expect(article).toContainText("No text content in this output.");
	}
	if (presentation.outputs.length === 0)
		await expect(panel.locator(".flow-no-output")).toHaveText(
			"No output was published in this run.",
		);
	return causalSeqs;
}

/**
 * The rendered body must carry the output's actual text, never just a viewer shell with its
 * fixed buttons. The expected rendering is the product's own pure decision (flowOutputBodyPlan):
 * a JSON document tree whose every leaf value is present and visible and whose source view
 * equals the formatted JSON character for character; formatted JSON source for a value with no
 * tree; or message Markdown containing every readable line of the text.
 */
async function assertFlowOutputBody(article: Locator, text: string, isJson: boolean, nodeKind?: string) {
	const parts = splitFlowRunOutput(text, nodeKind);
	if (parts.data !== null && typeof parts.data === "object") {
		if (parts.text.trim()) await assertMarkdownText(article.locator(".message-markdown").first(), parts.text);
		const data = article.locator('section[aria-label="Result data"]');
		await expect(data).toBeVisible();
		await assertFlowOutputBody(data, JSON.stringify(parts.data), true);
		return;
	}
	const plan = flowRunOutputBodyPlan(text, isJson);
	if (plan.kind === "tree") {
		const viewer = article.locator(".json-document-viewer").first();
		await expect(viewer).toBeVisible();
		const tree = viewer.locator(".json-tree");
		await expect(tree).toBeVisible();
		await tree.getByRole("button", { name: "Expand all", exact: true }).click();
		const rootSummary = tree.locator(".json-tree-node.root > .json-tree-line .json-tree-summary");
		await expect(rootSummary).toBeVisible();
		await expect(rootSummary).toHaveText(jsonBranchSummary(plan.value));
		await assertScenarioJsonTreeLeaves(tree, plan.value);
		await viewer.locator("button.json-document-mode").click();
		await assertSourceCode(viewer, plan.code);
		return;
	}
	if (plan.kind === "source") {
		await assertSourceCode(article.locator(".source-code-viewer").first(), plan.code);
		return;
	}
	await assertMarkdownText(article.locator(".message-markdown").first(), plan.text);
}

/** Every rendered JSON leaf must retain its value and document order. */
export async function assertScenarioJsonTreeLeaves(tree: Locator, value: JsonValue) {
	const leaves = jsonLeafTexts(value);
	const values = tree.locator(".json-tree-value, [data-value-marker]");
	await expect(values).toHaveCount(leaves.length);
	if (leaves.length > 0) {
		await expect(values.first()).toBeVisible();
		await expect(values.last()).toBeVisible();
		expect(await values.allTextContents()).toEqual(leaves);
	}
}

/** The source viewer preserves the exact code text when it highlights tokens. */
async function assertSourceCode(scope: Locator, code: string) {
	const pre = scope.locator('[data-streamdown="code-block-body"] pre').first();
	await expect(pre).toBeVisible();
	await expect.poll(() => pre.locator("code").textContent()).toBe(code.replace(/\n+$/, ""));
}

/**
 * Every readable fragment of the Markdown text appears in the rendered, visible text: headings,
 * list items, table cells, emphasis and links with their markers removed, inline and fenced code
 * verbatim, and a fenced JSON document as the tree the page renders it into. Compared with all
 * whitespace removed on both sides, so wrapping and layout gaps do not matter. A fragment-level
 * containment check over the whole text, not a byte-exact comparison.
 */
async function assertMarkdownText(markdown: Locator, text: string) {
	await expect(markdown).toBeVisible();
	const rendered = squashWhitespace(await markdown.innerText());
	expect(rendered.length, "rendered Markdown text").toBeGreaterThan(0);
	for (const fragment of markdownPlainFragments(text)) {
		expect(rendered, `rendered Markdown contains "${fragment}"`).toContain(squashWhitespace(fragment));
	}
}

function squashWhitespace(text: string): string {
	return text.replace(/\s+/g, "");
}

/** Leaf values in document order as the tree prints them: strings as written, the empty string as its marker. */
function jsonLeafTexts(value: JsonValue): string[] {
	if (value === null || typeof value !== "object") return [jsonValueText(value)];
	const items = Array.isArray(value) ? value : Object.values(value);
	return items.flatMap((item) => jsonLeafTexts(item));
}

function jsonValueText(value: JsonValue): string {
	return typeof value === "string" ? (value === "" ? "(empty)" : value) : String(value);
}

function jsonBranchSummary(value: JsonValue): string {
	if (Array.isArray(value)) return `[${value.length} ${value.length === 1 ? "item" : "items"}]`;
	const count = value !== null && typeof value === "object" ? Object.keys(value).length : 0;
	return `{${count} ${count === 1 ? "key" : "keys"}}`;
}

/**
 * Readable fragments of Markdown text as the page shows them. Exported for its own unit test.
 * A fenced JSON object or array renders as a document tree opened at its root: the root summary,
 * each top-level key and each top-level value (nested branches as their summaries).
 */
export function markdownPlainFragments(text: string): string[] {
	const fragments: string[] = [];
	let fence: { language: string; lines: string[] } | undefined;
	const flushFence = () => {
		if (!fence) return;
		const body = fence.lines.join("\n");
		const parsed = fence.language === "json" ? parseJsonDocument(body) : undefined;
		if (parsed !== undefined) {
			fragments.push(jsonBranchSummary(parsed));
			const entries: ReadonlyArray<readonly [string, JsonValue]> = Array.isArray(parsed)
				? parsed.map((item, index) => [String(index), item] as const)
				: Object.entries(parsed as Record<string, JsonValue>);
			for (const [key, item] of entries) {
				fragments.push(`${key}:`);
				fragments.push(item !== null && typeof item === "object" ? jsonBranchSummary(item) : jsonValueText(item));
			}
		} else for (const line of fence.lines) if (line.trim()) fragments.push(line.trim());
		fence = undefined;
	};
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		const fenceStart = /^(```|~~~)\s*([A-Za-z0-9_-]*)/.exec(line);
		if (fenceStart) {
			if (fence) flushFence();
			else fence = { language: fenceStart[2]?.toLowerCase() ?? "", lines: [] };
			continue;
		}
		if (fence) { fence.lines.push(rawLine); continue; }
		if (!line) continue;
		if (/^[-*_]{3,}$/.test(line)) continue;
		if (/^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(line)) continue;
		const cells = line.startsWith("|") ? line.split("|").slice(1, -1) : [line];
		for (const cell of cells) {
			// Inline code is shown verbatim; the prose around it loses its markers.
			for (const segment of cell.split(/(`[^`]+`)/)) {
				if (!segment) continue;
				if (/^`[^`]+`$/.test(segment)) { fragments.push(segment.slice(1, -1)); continue; }
				const plain = segment
					.replace(/^\s*#{1,6}\s+/, "")
					.replace(/^\s*>\s?/, "")
					.replace(/^\s*(?:[-*+]|\d+[.)])\s+(\[[ xX]\]\s+)?/, "")
					.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
					.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
					.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
					.replace(/\*(?=\S)(.+?)(?<=\S)\*/g, "$1")
					.replace(/(^|\s)_(?=\S)(.+?)(?<=\S)_(?=\s|$|[.,;:!?)])/g, "$1$2")
					.replace(/~~(.+?)~~/g, "$1")
					.replace(/\\([\\`*_{}\[\]()#+\-.!|>~])/g, "$1")
					.trim();
				if (plain) fragments.push(plain);
			}
		}
	}
	if (fence) flushFence();
	return fragments;
}

function parseJsonDocument(text: string): JsonValue | undefined {
	try {
		const value = JSON.parse(text) as JsonValue;
		return value !== null && typeof value === "object" ? value : undefined;
	} catch { return undefined; }
}

/** Graph inspect deliberately has a compact name/status row and no Dropdown. */
export async function assertScenarioGraphInspectRow(panel: Locator, detail: OperationDetailDTO, rowCompactTarget?: string) {
	if (!["tool:introspection.graph", "tool:graph.inspect"].includes(detail.operation.tool_id ?? "")) return false;
	if (detail.view.kind !== "tool") throw new Error("Graph inspect lacks its Tool detail DTO.");
	const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
	const introspection = detail.view.introspection?.result;
	const structured = object(detail.view.structured_value);
	const selected = object(structured.selected_preview ?? structured.selected_version);
	const name = detail.operation.compact_target ?? object(introspection?.data).name ?? structured.name ?? selected.name ?? (introspection?.view === "list" ? "Graphs" : undefined);
	await expect(panel.locator(".tool-kind")).toHaveText("Graph Inspect");
	// The row renders the conversation page's compact target: the graph name when the inspect
	// succeeded, "<view> · <graph id>" when it failed (introspection details carry no input value).
	const shownName = rowCompactTarget ?? (typeof name === "string" && name ? name : undefined);
	if (!shownName) throw new Error("Graph inspect lacks a conversation compact target or a saved graph name.");
	await expect(panel.locator(".tool-primary")).toHaveText(shownName);
	const errorMessage = detail.view.error?.message;
	if (detail.operation.outcome && detail.operation.outcome !== "success" && errorMessage) {
		await expect(panel.locator(".tool-secondary")).toContainText(errorMessage.slice(0, 80));
	}
	await expect(panel.locator(".tool-result")).toHaveText(detail.operation.outcome ?? detail.operation.operation_status);
	// A compact row: no dropdown toggle or inline detail. The graph name itself may be the
	// one button, which navigates to the Operation detail.
	await expect(panel.locator("button.transcript-tool-line, button.tool-row-toggle, .transcript-tool-detail, .introspection-view")).toHaveCount(0);
	const buttons = panel.getByRole("button");
	expect(await buttons.count()).toBeLessThanOrEqual(1);
	if (await buttons.count()) await expect(buttons).toHaveText(shownName);
	return true;
}

/** Saved introspection returns render their actual view; legacy saves keep records. */
export async function assertScenarioIntrospectionDisplay(
	panel: Locator,
	detail: OperationDetailDTO,
	rowCompactTarget?: string,
) {
	if (await assertScenarioGraphInspectRow(panel, detail, rowCompactTarget)) return;
	if (detail.view.kind !== "tool" || !detail.view.introspection) return;
	const view = detail.view.introspection;
	if (!view.result) {
		await expect(panel.locator(".introspection-view")).toHaveCount(0);
		await expect(
			panel
				.locator(".inline-operation-body, .introspection-operation-detail")
				.first(),
		).toBeVisible();
		if (view.records?.length)
			expect(
				await panel
					.locator(
						'.inline-result-list > li, [data-testid="introspection-record"]',
					)
					.count(),
			).toBeGreaterThan(0);
		return;
	}
	const introspection = panel.locator(".introspection-view");
	await expect(introspection).toBeVisible();
	await expect(introspection).toHaveAttribute(
		"data-introspection-domain",
		view.result.domain,
	);
	await expect(introspection).toHaveAttribute(
		"data-introspection-view",
		view.result.view,
	);
	await expect(
		introspection.locator(".operation-record-count, .introspection-result-list"),
	).toHaveCount(0);
	const data = view.result.data;
	if (
		data &&
		typeof data === "object" &&
		!Array.isArray(data) &&
		Array.isArray(data.items)
	)
		await expect(introspection.getByTestId("introspection-item")).toHaveCount(
			data.items.length,
		);
	if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray(data.matches)) {
		const groups = introspection.locator(".introspection-match-group");
		await expect(groups).toHaveCount(data.matches.length);
		let matchedLineCount = 0;
		for (const [index, match] of data.matches.entries()) {
			if (!match || typeof match !== "object" || Array.isArray(match) || !Array.isArray(match.lines)) continue;
			const expectedLines = match.lines.map(line => {
				if (!line || typeof line !== "object" || Array.isArray(line)) throw new Error("Saved grep line is not an object.");
				return { line: String(line.line ?? ""), text: String(line.text ?? ""), matched: line.matched === true };
			});
			matchedLineCount += expectedLines.filter(line => line.matched).length;
			expect(await groups.nth(index).locator(".introspection-lines > div").evaluateAll(lines => lines.map(line => ({
				line: line.querySelector(".introspection-line-number")?.textContent ?? "",
				text: line.querySelector("pre")?.textContent ?? "",
				matched: line.classList.contains("introspection-match"),
			})))).toEqual(expectedLines);
		}
		await expect(introspection.getByRole("heading", { name: `Matching lines ${matchedLineCount}`, exact: true })).toBeVisible();
		if (data.scan_complete === false) await expect(introspection).toContainText("The selected scope was only partially scanned.");
		if (data.selection_complete === false) await expect(introspection).toContainText("Some matching content was omitted from this return.");
	}
	const raw = introspection.locator(".introspection-model-text");
	if (
		view.model_text !== undefined &&
		data &&
		typeof data === "object" &&
		!Array.isArray(data) &&
		data.available !== true
	)
		await expect(raw).toHaveCount(1);
	if (await raw.count()) {
		if (view.model_text === undefined)
			throw new Error("Tool return text disclosure has no saved model text.");
		if (
			!(await raw.evaluate((element) => (element as HTMLDetailsElement).open))
		)
			await raw.locator("summary").click();
		expect(await raw.locator("pre").textContent()).toBe(view.model_text === "" ? '""' : view.model_text);
		await raw.locator("summary").click();
	}
}
