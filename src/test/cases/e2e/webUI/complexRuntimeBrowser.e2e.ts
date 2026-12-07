import type { ModelRequest } from "../../../../model";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test } from "../../../support/e2e/browserTest";
import {
	BUILD_PROMPT,
	REPAIR_PROMPT,
	RESTART_PROMPT,
} from "../../../support/e2e/complexProductHost.support";
import { ComplexRuntimeBrowserHarness } from "../../../support/e2e/complexRuntimeBrowser.support";
import { testTime } from "../../../support/common/testTime";

const placeholder = "Ask Captain anything, or describe a Graph you want";

async function send(page: Page, text: string) {
	await page.getByPlaceholder(placeholder).fill(text, { timeout: testTime(20_000) });
	await page.getByRole("button", { name: "Send", exact: true }).click();
}
function session(page: Page) {
	const id = new URL(page.url()).searchParams.get("session");
	expect(id).toBeTruthy();
	return id!;
}
async function galleryFindings(page: Page) {
	return page.evaluate(() => {
		const button = document.querySelector("button");
		const label = button?.textContent?.trim() ?? "";
		const viewportWidth = innerWidth;
		const documentWidth = document.documentElement.scrollWidth;
		return {
			viewport_width: viewportWidth,
			document_width: documentWidth,
			actual_cta_label: label,
			findings: [
				...(documentWidth > viewportWidth + 1
					? ["PAGE_HORIZONTAL_OVERFLOW"]
					: []),
				...(label !== "Plan a visit" ? ["CTA_LABEL_MISMATCH"] : []),
			],
		};
	});
}

function assertExactNativeResult(request: ModelRequest, invocation: Record<string, any>) {
 const source = JSON.parse(invocation.source_json);
 const stored = JSON.parse(invocation.result_json);
 expect(stored.tool_invocation_id).toBe(invocation.tool_invocation_id);
 const results = request.input.flatMap(item => item.tool_result?.toolCallId === source.model_tool_call_id ? [item.tool_result] : []);
 expect(results, "This exact completed native invocation must reach the next request").toHaveLength(1);
 expect(results[0]).toMatchObject({ toolId: invocation.tool_id, ok: stored.ok, toolArguments: source.arguments_json });
 expect(results[0]?.structured).toMatchObject(stored.payload.structured);
}

test("COMP-WEBVIS actual browser findings cause native File repair and a rebuilt working preview", async ({
	page,
	browser,
}) => {
	test.setTimeout(testTime(120_000));
	const harness = new ComplexRuntimeBrowserHarness();
	const preview = await page.context().newPage();
	try {
		const host = await harness.start("visual");
		await harness.browserEvidence(browser);
		await page.goto(host.web_url);
		await send(page, BUILD_PROMPT);
		await expect(
			page.getByText(
				"The gallery files and real build are ready for browser review.",
				{ exact: true },
			),
		).toBeVisible({ timeout: testTime(45_000) });
		const sessionId = session(page);
		expect(host.preview_url).toBeTruthy();
		await preview.setViewportSize({ width: 430, height: 932 });
		await preview.goto(host.preview_url!);
		const before = await galleryFindings(preview);
		expect(before.findings).toEqual([
			"PAGE_HORIZONTAL_OVERFLOW",
			"CTA_LABEL_MISMATCH",
		]);
		await harness.record("browser-finding-before", before);
		await harness.capture(preview, "gallery-before-narrow");
		const findingMessage = `${REPAIR_PROMPT}\n${JSON.stringify(before)}`;
		await send(page, findingMessage);
		await expect(
			page.getByText(
				"The observed gallery defects are repaired and the real build passed. Review the updated page.",
				{ exact: true },
			),
		).toBeVisible({ timeout: testTime(45_000) });
		const traces = harness.jsonLines("model-requests.jsonl");
		const findingRequest = traces.find((row) =>
			row.request.input.some(
				(item: { role_hint?: string; text: string }) =>
					item.role_hint === "user" && item.text.includes(findingMessage),
			),
		);
		expect(
			findingRequest,
			"Observed browser facts must enter a real ModelRequest through Captain Send",
		).toBeDefined();
		const after = [];
		for (const viewport of [
			{ width: 430, height: 932 },
			{ width: 1200, height: 800 },
		]) {
			await preview.setViewportSize(viewport);
			await preview.reload();
			const finding = await galleryFindings(preview);
			expect(finding.findings).toEqual([]);
			await preview
				.getByRole("button", { name: "Plan a visit", exact: true })
				.click();
			await expect(preview.getByRole("status")).toHaveText(
				"Your gallery visit is confirmed.",
			);
			after.push(finding);
			await harness.capture(preview, `gallery-repaired-${viewport.width}`);
		}
		await harness.capture(page, "gallery-product-tool-chain");
		const facts = harness.readRuntime(sessionId);
		expect(facts.tools.map((row) => row.tool_id)).toEqual([
			"tool:file.write",
			"tool:file.write",
			"tool:shell.exec",
			"tool:file.update",
			"tool:shell.exec",
		]);
		for (const invocation of facts.tools) {
			expect(invocation).toMatchObject({
				operation_status: "finished",
				outcome: "success",
			});
			expect(invocation.source_tool_call_item_id).toBeTruthy();
			expect(invocation.result_item_id).toBeTruthy();
			const source = facts.models.find(
				(row) => row.model_call_id === invocation.source_model_call_id,
			);
			expect(source).toBeDefined();
			expect(invocation.created_event_seq).toBeGreaterThan(
				source!.created_event_seq,
			);
			const next = facts.models.find(
				(row) =>
					row.turn_id === source!.turn_id &&
					row.call_ordinal === source!.call_ordinal + 1,
			);
			expect(
				next,
				"Every native result must lead to the next real ModelCall",
			).toBeDefined();
			expect(next!.created_event_seq).toBeGreaterThan(
				invocation.last_event_seq,
			);
			const followup = traces.find(row => row.call.model_call_id === next!.model_call_id);
			expect(followup).toBeDefined();
			assertExactNativeResult(followup!.request, invocation);

		}
		expect(facts.models).toHaveLength(7);
		expect(facts.foreign_keys).toEqual([]);
		await harness.record("visual-repair-proof", {
			session_id: sessionId,
			observed_user_message: findingMessage,
			finding_model_call_id: findingRequest!.call.model_call_id,
			before,
			after,
			runtime: facts,
		});
	} finally {
		try {
			await preview.close();
		} finally {
			await harness.finish();
		}
	}
});

test("COMP-RECOVERY real product-host loss reopens the same database and resumes without repeating a finished native effect", async ({
	page,
	browser,
}) => {
	test.setTimeout(testTime(120_000));
	const harness = new ComplexRuntimeBrowserHarness();
	try {
		const initial = await harness.start("restart");
		await harness.browserEvidence(browser);
		await page.goto(initial.web_url);
		await send(page, RESTART_PROMPT);
		await harness.waitFor(
			() => existsSync(join(harness.root, "in-flight-request.json")),
			"native result followed by an in-flight ModelCall",
		);
		const sessionId = session(page);
		const effect = join(harness.root, "workspace/completed-effects.txt");
		expect(readFileSync(effect, "utf8")).toBe("COMPLETED_ONCE\n");
		const before = harness.readRuntime(sessionId);
		expect(before.tools).toHaveLength(1);
		expect(before.tools[0]).toMatchObject({
			tool_id: "tool:shell.exec",
			operation_status: "finished",
			outcome: "success",
		});
		expect(before.models.at(-1)).toMatchObject({ operation_status: "running" });
		await harness.capture(page, "restart-before-process-loss");
		await harness.stopHost(true);
		const reopened = await harness.startHost(2, sessionId);
		expect(reopened.pid).not.toBe(initial.pid);
		expect(reopened.workspace).toBe(initial.workspace);
		await page.goto(
			`${reopened.web_url}/?session=${encodeURIComponent(sessionId)}`,
		);
		const resume = page.getByRole("button", { name: "Resume", exact: true });
		await expect(resume).toBeVisible({ timeout: testTime(20_000) });
		expect(
			existsSync(join(harness.root, "continued-request.json")),
			"No automatic continuation before explicit Resume",
		).toBe(false);
		const recovered = harness.readRuntime(sessionId);
		expect(recovered.db_path).toBe(before.db_path);
		expect(recovered.tools).toEqual(before.tools);
		expect(recovered.models.at(-1)).toMatchObject({
			operation_status: "crashed",
			outcome: "unknown",
		});
		await harness.capture(page, "restart-recovery-ready");
		await resume.click();
		await expect(
			page.getByText(
				"Recovered the interrupted response. The completed native side effect remains exactly once.",
				{ exact: true },
			),
		).toBeVisible({ timeout: testTime(30_000) });
		const after = harness.readRuntime(sessionId);
		const continued = JSON.parse(readFileSync(join(harness.root, "continued-request.json"), "utf8"));
		assertExactNativeResult(continued.request, before.tools[0]!);

		expect(after.tools).toEqual(before.tools);
		expect(readFileSync(effect, "utf8")).toBe("COMPLETED_ONCE\n");
		expect(after.models).toHaveLength(3);
		expect(after.models.at(-1)).toMatchObject({
			operation_status: "finished",
			outcome: "success",
		});
		expect(after.turns).toHaveLength(2);
		expect(after.turns[0]).toMatchObject({ status: "interrupted" });
		expect(after.turns[1]).toMatchObject({
			retry_of_turn_id: after.turns[0]!.turn_id,
			status: "completed",
		});
		expect(after.foreign_keys).toEqual([]);
		for (const viewport of [
			{ width: 1200, height: 800 },
			{ width: 430, height: 932 },
		]) {
			await page.setViewportSize(viewport);
			if (viewport.width < 600) {
				await page
					.getByRole("button", { name: "Collapse navigation", exact: true })
					.click();
				await expect(
					page.getByRole("button", { name: "Expand navigation", exact: true }),
				).toBeVisible();
				await page
					.getByText(
						"Recovered the interrupted response. The completed native side effect remains exactly once.",
						{ exact: true },
					)
					.scrollIntoViewIfNeeded();
			}
			const metrics = await harness.capture(
				page,
				`restart-resumed-${viewport.width}`,
			);
			expect(metrics.document.width).toBeLessThanOrEqual(viewport.width + 1);
		}
		await harness.record("restart-proof", {
			initial,
			reopened,
			session_id: sessionId,
			before,
			recovered,
			after,
			effect_text: readFileSync(effect, "utf8"),
			continuation: JSON.parse(
				readFileSync(join(harness.root, "continued-request.json"), "utf8"),
			),
		});
	} finally {
		await harness.finish();
	}
});
