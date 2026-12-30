import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import type { AdapterStreamInput, ModelStreamEvent } from "../../../../model";
import { StabilizationAdapter, StabilizationBrowserHarness } from "../../../support/harnesses/uiStabilizationBrowser";
import { testTime } from "../../../support/common/testTime";

/** Two drafting branches in parallel; only the first has a Teammate. */
const SOURCE = `name: Drafting
execution_profile: {rerun: safe, recovery: restart, reason: Each draft is written again on a rerun.}
nodes:
  start_1: {kind: StartNode, label: Begin}
  split_1:
    kind: TypeScriptNode
    label: Split the work
    code: |
      return "go";
  draft_1:
    kind: AINode
    label: Draft part one
    teammate: writer
    initial_prompt: |
      Draft part one. Complete with text: the draft.
  draft_2:
    kind: AINode
    label: Draft part two
    initial_prompt: |
      Draft part two. Complete with text: the draft.
  merge_1:
    kind: TypeScriptNode
    label: Merge the drafts
    code: |
      return "merged";
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > split_1:
  split_1 > draft_1:
  split_1 > draft_2:
  draft_1 > merge_1: {input: one}
  draft_2 > merge_1: {input: two}
  merge_1 > end_1:
`;

const TEAMMATE = (id: string, name: string) => `---
schema_version: 1
id: ${id}
name: ${name}
description: ${name} for the drafting test.
---
You are the ${name.toLowerCase()}.
`;

/** Captain creates the Graph from source on the first message and answers plainly after that. */
class EditorAdapter extends StabilizationAdapter {
	override async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const sessionCalls = this.requests.filter(request => request.request.provenance.session_id === input.request.provenance.session_id).length;
		this.requests.push({ at: new Date().toISOString(), call: input.call_context, request: structuredClone(input.request) });
		const event: ModelStreamEvent = sessionCalls === 0
			? { kind: "tool_call_completed", tool_call: { tool_call_id: "create", tool_id: "tool:graph.create", arguments_json: { source: SOURCE } } }
			: { kind: "text_delta", text: sessionCalls === 1 ? "Created the drafting Graph." : "Noted." };
		this.outputs.push({ call: input.call_context, event });
		yield event;
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}

class EditorHarness extends StabilizationBrowserHarness {
	override readonly adapter = new EditorAdapter();
	override async start() {
		const teammates = join(this.workspace, ".nimblings", "teammates");
		await mkdir(teammates, { recursive: true });
		await writeFile(join(teammates, "writer.md"), TEAMMATE("writer", "Writer"));
		await writeFile(join(teammates, "reviewer.md"), TEAMMATE("reviewer", "Reviewer"));
		await super.start();
	}
}

const harness = new EditorHarness();
test.beforeAll(() => harness.start());
test.afterAll(() => harness.stop());

const savedTask = "Draft part two in at most five sentences.\nComplete with text: the draft.";
const newerTask = "Draft part two in three sentences.\nComplete with text: the draft.";

function gate() {
	let release!: () => void;
	const promise = new Promise<void>(resolve => { release = resolve; });
	return { promise, release };
}

async function openDraftComposer(page: Page) {
	await page.goto(harness.url);
	const composer = page.getByPlaceholder("Ask Captain anything, or describe a Graph you want");
	const newConversation = page.getByRole("button", { name: "New conversation" }).first();
	await expect(composer.or(newConversation)).toBeVisible({ timeout: testTime(15_000) });
	if (await newConversation.isVisible() && !(await composer.isVisible())) {
		await newConversation.click();
	}
	return composer;
}

async function openEditor(page: Page) {
	await page.setViewportSize({ width: 1400, height: 900 });
	const composer = await openDraftComposer(page);
	await composer.fill("Create the drafting Graph.");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText("Created the drafting Graph.", { exact: true })).toBeVisible({ timeout: testTime(20_000) });
	await page.locator(".tree-title", { hasText: "Drafting" }).first().click();
	await expect(page.locator(".graph-runtime-details")).toContainText("V1");
	await page.locator(".react-flow__node", { hasText: "Draft part two" }).click();
	const inspector = page.locator(".graph-inspector");
	await inspector.getByRole("button", { name: "Edit task", exact: true }).click();
	const editor = inspector.getByRole("region", { name: "Edit AINode" });
	const oldPreview = await page.locator(".graph-page").getAttribute("data-graph-preview-id");
	expect(oldPreview).toBeTruthy();
	return { inspector, editor, oldPreview: oldPreview!, task: editor.getByLabel("Task", { exact: true }) };
}

// Hold the old preview read in the first, Session-wide invalidation. The
// Session and new preview reads remain real and free to mount revision 2.
// Releasing this read lets command-hooks perform its second invalidation;
// completion of that real V2 response precedes the old editor's save tail.
async function holdSaveRefresh(page: Page, oldPreview: string) {
	const held = gate();
	let blocked = 0;
	await page.route(`**/graph-previews/${oldPreview}`, async route => {
		if (route.request().method() !== "GET") return route.continue();
		blocked++;
		await held.promise;
		await route.continue();
	});
	return {
		release: held.release,
		wait: () => expect.poll(() => blocked).toBeGreaterThan(0),
		async finish() {
			const response = page.waitForResponse(response => response.request().method() === "GET"
				&& /\/graph-previews\/graph_preview_[^/]+$/.test(new URL(response.url()).pathname)
				&& !response.url().endsWith(`/${oldPreview}`));
			held.release();
			expect((await response).status()).toBe(200);
			await (await response).finished();
		},
	};
}

test("B: a saved draft closes after revision remount precedes save completion", async ({ page }) => {
	test.setTimeout(testTime(30_000));
	const { inspector, editor, task, oldPreview } = await openEditor(page);
	await task.fill(savedTask);
	const oldEditor = await editor.elementHandle();
	const refresh = await holdSaveRefresh(page, oldPreview);
	try {
		const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/graph-previews/ai-node"));
		await inspector.getByRole("button", { name: "Save new revision", exact: true }).click();
		expect(await (await saved).json()).toMatchObject({ status: "completed" });
		await refresh.wait();
		await expect(page.locator(".graph-runtime-details")).toContainText("V2");
		await expect.poll(() => oldEditor!.evaluate(element => element.isConnected)).toBe(false);
		await expect(editor.getByRole("status")).toContainText("Your draft is kept");
		await refresh.finish();
		await expect(editor, "B: saved draft must close in the currently mounted revision").toHaveCount(0);
	} finally {
		refresh.release();
	}
});

test("C: a rejected save retains its task and Teammate draft across remount", async ({ page }) => {
	test.setTimeout(testTime(30_000));
	const { inspector, editor, task } = await openEditor(page);
	await task.fill(newerTask);
	await editor.getByLabel("Teammate", { exact: true }).selectOption("writer");
	const held = gate();
	const requested = gate();
	await page.route("**/graph-previews/ai-node", async route => {
		requested.release();
		await held.promise;
		await route.continue();
	});
	try {
		await inspector.getByRole("button", { name: "Save new revision", exact: true }).click();
		await requested.promise;
		await expect(inspector.getByRole("button", { name: "Saving…", exact: true })).toBeDisabled();
		held.release();
		await expect(editor.getByRole("alert")).toContainText("Teammate writer works in more than one parallel branch");
		await expect(task).toHaveValue(newerTask);
		await page.locator(".react-flow__node", { hasText: "Draft part one" }).click();
		await expect(inspector.getByRole("heading", { name: "Draft part one", exact: true })).toBeVisible();
		await page.locator(".react-flow__node", { hasText: "Draft part two" }).click();
		await expect(inspector.getByRole("heading", { name: "Draft part two", exact: true })).toBeVisible();
		await inspector.getByRole("tab", { name: "Task", exact: true }).click();
		await expect(task).toHaveValue(newerTask);
		await expect(editor.getByLabel("Teammate", { exact: true })).toHaveValue("writer");
		await expect(page.locator(".graph-runtime-details")).toContainText("V1");
	} finally {
		held.release();
	}
});

test("D: an old save preserves a later draft edited while saving", async ({ page }) => {
	test.setTimeout(testTime(30_000));
	const { inspector, editor, task, oldPreview } = await openEditor(page);
	await task.fill(savedTask);
	const refresh = await holdSaveRefresh(page, oldPreview);
	try {
		await inspector.getByRole("button", { name: "Save new revision", exact: true }).click();
		await refresh.wait();
		await expect(page.locator(".graph-runtime-details")).toContainText("V2");
		await expect(editor.getByRole("status")).toContainText("Your draft is kept");
		await task.fill(newerTask);
		await refresh.finish();
		await page.locator(".react-flow__node", { hasText: "Draft part one" }).click();
		await expect(inspector.getByRole("heading", { name: "Draft part one", exact: true })).toBeVisible();
		await page.locator(".react-flow__node", { hasText: "Draft part two" }).click();
		await expect(inspector.getByRole("heading", { name: "Draft part two", exact: true })).toBeVisible();
		await inspector.getByRole("tab", { name: "Task", exact: true }).click();
		await expect(task, "D: old save must not clear a newer draft").toHaveValue(newerTask);
	} finally {
		refresh.release();
	}
});

test("a person changes an AINode's task and Teammate on the Graph page, and Captain hears of it once", async ({ page }) => {
	test.setTimeout(testTime(90_000));
	await page.setViewportSize({ width: 1400, height: 900 });
	const composer = await openDraftComposer(page);
	await composer.fill("Create the drafting Graph.");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText("Created the drafting Graph.", { exact: true })).toBeVisible({ timeout: testTime(20_000) });

	await page.locator(".tree-title", { hasText: "Drafting" }).first().click();
	await expect(page.locator("[data-testid='graph-canvas']")).toBeVisible();
	await expect(page.locator(".graph-runtime-details")).toContainText("V1");
	await page.locator(".react-flow__node", { hasText: "Draft part two" }).click();
	const inspector = page.locator(".graph-inspector");
	await inspector.getByRole("button", { name: "Edit task", exact: true }).click();
	const editor = inspector.getByRole("region", { name: "Edit AINode" });
	const teammate = editor.getByLabel("Teammate", { exact: true });
	await expect(teammate).toHaveValue("");
	await expect(teammate.locator("option")).toHaveText(["No Teammate", "Reviewer", "Writer"]);

	// Writer already works in the other parallel branch: the compiler refuses, the page lists both nodes, the draft stays.
	await teammate.selectOption("writer");
	await inspector.getByRole("button", { name: "Save new revision", exact: true }).click();
	const alert = editor.getByRole("alert");
	await expect(alert).toContainText("Teammate writer works in more than one parallel branch");
	await expect(alert.getByRole("button", { name: "Draft part one" })).toBeVisible();
	await expect(alert.getByRole("button", { name: "Draft part two" })).toBeVisible();
	await expect(teammate).toHaveValue("writer");
	await expect(page.locator(".graph-runtime-details")).toContainText("V1");
	await alert.getByRole("button", { name: "Draft part one" }).click();
	await expect(editor).toBeVisible();
	await harness.capture(page, "graph-ai-node-editor-conflict");

	// Another Teammate and a shorter task save together as revision 2.
	await teammate.selectOption("reviewer");
	const task = editor.getByLabel("Task", { exact: true });
	await task.fill("Draft part two in at most five sentences.\nComplete with text: the draft.");
	await inspector.getByRole("button", { name: "Save new revision", exact: true }).click();
	await expect(page.locator(".graph-runtime-details")).toContainText("V2", { timeout: testTime(10_000) });
	await expect(editor).toHaveCount(0);
	await page.locator(".react-flow__node", { hasText: "Draft part two" }).click();
	await expect(inspector.locator(".ai-node-teammate")).toContainText("Reviewer");
	await expect(inspector.locator(".ai-node-task pre")).toHaveText("Draft part two in at most five sentences.\nComplete with text: the draft.");
	await harness.capture(page, "graph-ai-node-editor-saved");

	// A narrow window keeps the editor and its buttons inside the Inspector.
	await page.setViewportSize({ width: 760, height: 900 });
	await inspector.getByRole("button", { name: "Edit task", exact: true }).click();
	await expect(inspector.getByRole("button", { name: "Save new revision", exact: true })).toBeVisible();
	const overflow = await editor.evaluate((element) => element.scrollWidth - element.clientWidth);
	expect(overflow).toBeLessThanOrEqual(1);
	await harness.capture(page, "graph-ai-node-editor-narrow");
	await page.setViewportSize({ width: 1400, height: 900 });

	// A draft outlives a newer revision saved elsewhere: here another page changes draft_1 while this one edits draft_2.
	await task.fill("Draft part two in three sentences.\nComplete with text: the draft.");
	const sessionId = new URL(page.url()).searchParams.get("session");
	const v2 = await page.locator(".graph-page").getAttribute("data-graph-preview-id");
	const elsewhere = await page.request.post(`${harness.url}/sessions/${sessionId}/graph-previews/ai-node`, { data: {
		client_command_id: "edit_from_another_page",
		payload: { graph_id: await page.locator(".graph-page").getAttribute("data-graph-id"), base_snapshot_id: `snapshot_${v2}`,
			graph_node_id: "draft_1", initial_prompt: "Draft part one in two sentences.\nComplete with text: the draft.", requested_by: { actor_id: "actor_captain" } },
	} });
	expect(await elsewhere.json()).toMatchObject({ status: "completed" });

	// Captain's next Turn opens with one context update naming both saves, each node's Teammate and task change.
	await page.locator(".tab-kind-captain").click();
	await composer.fill("What changed?");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText("Noted.", { exact: true })).toBeVisible({ timeout: testTime(20_000) });
	const updates = harness.adapter.requests.at(-1)!.request.input.filter((item) => item.title === "Context update");
	expect(updates).toHaveLength(1);
	expect(updates[0]!.text).toContain("The user changed Graph \"Drafting\"");
	expect(updates[0]!.text).toContain("revision 1 → 2");
	expect(updates[0]!.text).toContain("AINode draft_2 \"Draft part two\": now uses Teammate reviewer; task changed (unified diff):");
	expect(updates[0]!.text).toContain("+Draft part two in at most five sentences.");
	expect(updates[0]!.text).toContain("Revision 3 has been saved since and is the latest");
	expect(updates[0]!.text).toContain("revision 2 → 3");
	expect(updates[0]!.text).toContain("+Draft part one in two sentences.");
	await harness.record("graph-ai-node-editor-captain-update", { text: updates[0]!.text });

	// Back on the Graph, now at revision 3, the editor reopens with the draft and says the Graph changed under it.
	await page.locator(".tab-kind-graph").click();
	await expect(page.locator(".graph-runtime-details")).toContainText("V3");
	await page.locator(".react-flow__node", { hasText: "Draft part two" }).click();
	await expect(editor.getByRole("status")).toContainText("This Graph changed while you were editing");
	await expect(task).toHaveValue("Draft part two in three sentences.\nComplete with text: the draft.");
	await expect(teammate).toHaveValue("reviewer");
	await harness.capture(page, "graph-ai-node-editor-rebased");
	await inspector.getByRole("button", { name: "Save new revision", exact: true }).click();
	await expect(page.locator(".graph-runtime-details")).toContainText("V4", { timeout: testTime(10_000) });
	await page.locator(".react-flow__node", { hasText: "Draft part one" }).click();
	await expect(inspector.locator(".ai-node-task pre")).toHaveText("Draft part one in two sentences.\nComplete with text: the draft.");
});

test("E: header Edit task keeps Save new revision visible on short viewports and supports shortcuts", async ({ page }) => {
	test.setTimeout(testTime(45_000));
	await page.setViewportSize({ width: 1280, height: 640 });
	const composer = await openDraftComposer(page);
	await composer.fill("Create the drafting Graph.");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await expect(page.getByText("Created the drafting Graph.", { exact: true })).toBeVisible({ timeout: testTime(20_000) });
	await page.locator(".tree-title", { hasText: "Drafting" }).first().click();
	await expect(page.locator(".graph-runtime-details")).toContainText("V1");
	await page.locator(".react-flow__node", { hasText: "Draft part two" }).click();

	const inspector = page.locator(".graph-inspector");
	const headerEdit = inspector.getByRole("button", { name: "Edit task", exact: true });
	await expect(headerEdit).toBeVisible();
	await headerEdit.click();

	const editor = inspector.getByRole("region", { name: "Edit AINode" });
	const task = editor.getByLabel("Task", { exact: true });
	const saveButton = inspector.getByRole("button", { name: "Save new revision", exact: true });
	const cancelButton = inspector.getByRole("button", { name: "Cancel", exact: true });

	await expect(editor).toBeVisible();
	await expect(headerEdit).toHaveCount(0);
	await expect(inspector.locator(".graph-inspector-editing-state")).toHaveText("Editing task");
	await expect(task).toBeFocused();
	await expect(inspector.locator(".graph-prompt-status")).toHaveText("No changes yet");
	await expect(saveButton).toBeDisabled();

	// Fixed top action bar stays pinned even when the body scrolls on a short viewport.
	await task.evaluate((element) => { (element as HTMLTextAreaElement).style.height = "520px"; });
	const scrollBody = inspector.locator("[data-inspector-scroll]");
	const saveBefore = await saveButton.boundingBox();
	await scrollBody.evaluate((element) => { element.scrollTop = 180; });
	const inspectorBox = await inspector.boundingBox();
	const saveBox = await saveButton.boundingBox();
	const cancelBox = await cancelButton.boundingBox();
	expect(inspectorBox).toBeTruthy();
	expect(saveBefore).toBeTruthy();
	expect(saveBox).toBeTruthy();
	expect(cancelBox).toBeTruthy();
	expect(Math.abs(saveBox!.y - saveBefore!.y)).toBeLessThanOrEqual(1);
	expect(saveBox!.y + saveBox!.height).toBeLessThanOrEqual(inspectorBox!.y + inspectorBox!.height + 1);
	expect(saveBox!.y).toBeGreaterThanOrEqual(inspectorBox!.y);
	expect(cancelBox!.y + cancelBox!.height).toBeLessThanOrEqual(inspectorBox!.y + inspectorBox!.height + 1);
	const overflow = await editor.evaluate((element) => element.scrollWidth - element.clientWidth);
	expect(overflow).toBeLessThanOrEqual(1);

	// Switching tabs while editing shows "Back to task edit" instead of a duplicate "Edit task".
	await inspector.getByRole("tab", { name: "Attempts", exact: true }).click();
	const backToEdit = inspector.getByRole("button", { name: "Back to task edit", exact: true });
	await expect(backToEdit).toBeVisible();
	await backToEdit.click();
	await expect(editor).toBeVisible();

	// Pressing Escape without edits exits cleanly.
	await task.focus();
	await task.press("Escape");
	await expect(editor).toHaveCount(0);
	await expect(headerEdit).toBeVisible();

	// Reopen, edit, verify dirty status + inline Cancel confirm, and save via Cmd/Ctrl+Enter.
	await headerEdit.click();
	await expect(task).toBeFocused();
	await task.fill("Draft part two via shortcut.\nComplete with text: the draft.");
	await expect(inspector.locator(".graph-prompt-status")).toContainText("Unsaved changes");
	await expect(page.locator(".react-flow__node", { hasText: "Draft part two" }).locator(".graph-node-draft-badge")).toBeVisible();
	await expect(saveButton).toBeEnabled();
	await cancelButton.click();
	await expect(inspector.getByRole("button", { name: "Discard", exact: true })).toBeVisible();
	await inspector.getByRole("button", { name: "Keep editing", exact: true }).click();
	await task.focus();
	await task.press("ControlOrMeta+Enter");

	await expect(page.locator(".graph-runtime-details")).toContainText("V2", { timeout: testTime(10_000) });
	await expect(editor).toHaveCount(0);
	await expect(headerEdit).toBeVisible();

	// Clicking a TypeScriptNode opens directly on its flat TypeScript tab with display-only formatting and Original toggle.
	await page.locator(".react-flow__node", { hasText: "Merge the drafts" }).click();
	const tsViewer = inspector.locator(".source-code-viewer");
	await expect(tsViewer).toBeVisible();
	await expect(tsViewer).toHaveAttribute("data-code-display-view", "formatted", { timeout: testTime(10_000) });
	await expect(tsViewer.getByRole("button", { name: "Original", exact: true })).toBeVisible();
	await tsViewer.getByRole("button", { name: "Original", exact: true }).click();
	await expect(tsViewer).toHaveAttribute("data-code-display-view", "original");
	await tsViewer.getByRole("button", { name: "Formatted", exact: true }).click();
	await expect(tsViewer).toHaveAttribute("data-code-display-view", "formatted");
});
