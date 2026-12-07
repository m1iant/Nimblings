import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import type { ConversationItemDTO, ConversationPageDTO, ModelSelectionDTO } from "../../../../server";
import { testTime } from "../../../support/common/testTime";
import { heldQueue, stopAction } from "../../../support/fixtures/webUI/sessionStopFixtures";
import { test } from "../../../support/e2e/browserTest";
import { shellOperationDetail, MOVABLE_CALL_ID, baseUrl, EVIDENCE_DIR, fixtureState, FLOW_ELEMENT_ID, FLOW_RUN_ID, GRAPH_NAME, AI_NODE_PAGE, AI_NODE_TAB, openAINodeHarness, openFlowRun, publishTargetUpdated, publishCaptainConversationUpdated, publishFlowTimelineUpdated, resetInteractionFixtureState, SESSION_ID, waitForCommand , registerWebUiHarnessLifecycle } from "../../../support/harnesses/e2e/webUI/webuiHarness.support";

registerWebUiHarnessLifecycle();

const captainModel: ModelSelectionDTO = { status: "available", source: "current_configuration", scope: "captain", provider_id: "fixture", model_id: "gpt-6.1-sol", reasoning_effort: "high", effort_source: "conversation" };

async function conversationBodyLeft(page: Page, theme: string) {
	return page.locator(".conversation-history-viewport").evaluate((element, inset) => element.getBoundingClientRect().left + parseFloat(getComputedStyle(element).paddingLeft) + inset, theme === "notebook" ? 96 : 11);
}

async function expectLeft(locator: ReturnType<Page["locator"]>, x: number) {
	expect(Math.abs((await locator.boundingBox())!.x - x)).toBeLessThan(1);
}

/** The production Captain uses a conversation reference, rather than the harness's older embedded read-only page. */
async function installCaptainConversationFixture(page: Page) {
	await page.route(`**/sessions/${SESSION_ID}/elements/element_captain_agent`, async route => {
		const response = await route.fetch(); const body = await response.json();
		body.body = { kind: "conversation_reference", conversation_id: "conversation_captain" };
		await route.fulfill({ response, json: body });
	});
	await page.route("**/conversations/conversation_captain?*", async route => {
		const response = await route.fetch(); const body = await response.json();
		body.conversation.model_selection = captainModel;
		await route.fulfill({ response, json: body });
	});
}

for (const theme of ["classic", "notebook"]) for (const first of ["tree", "conversation"] as const) {
	test(`Captain status converges after ${first} arrives first and the other old read arrives late (${theme})`, async ({ page }) => {
		resetInteractionFixtureState();
		fixtureState.captainTurnStatus = "running";
		await installCaptainConversationFixture(page);
		await page.setViewportSize({ width: 1200, height: 800 });
		await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
		type Kind = "tree" | "conversation";
		type Phase = "initial" | "old" | "terminal" | "refresh";
		let phase: Phase = "initial";
		let completed = false;
		const reads = { tree: 0, conversation: 0 };
		const held = { old: { tree: [] as Array<ReturnType<typeof Promise.withResolvers<void>>>, conversation: [] as Array<ReturnType<typeof Promise.withResolvers<void>>> },
			terminal: { tree: [] as Array<ReturnType<typeof Promise.withResolvers<void>>>, conversation: [] as Array<ReturnType<typeof Promise.withResolvers<void>>> } };
		const released = new Set<string>();
		const release = (stage: "old" | "terminal", kind: Kind) => {
			released.add(`${stage}:${kind}`);
			held[stage][kind].forEach(gate => gate.resolve());
		};
		const hold = async (kind: Kind, stage: Phase) => {
			if (stage !== "old" && stage !== "terminal") return;
			if (released.has(`${stage}:${kind}`)) return;
			const gate = Promise.withResolvers<void>();
			held[stage][kind].push(gate);
			await gate.promise;
		};
		await page.route(`**/sessions/${SESSION_ID}/elements/tree*`, async route => {
			const stage = phase, status = completed ? "completed" : "running";
			const response = await route.fetch(), body = await response.json();
			const captainNode = body.nodes.find((node: { kind: string }) => node.kind === "captain_agent");
			captainNode.status = status;
			captainNode.related_refs = [{ kind: "conversation_turn", session_id: SESSION_ID, conversation_id: "conversation_captain", turn_id: fixtureState.captainTurnId }];
			await hold("tree", stage);
			await route.fulfill({ response, json: body }); reads.tree++;
		});
		await page.route("**/conversations/conversation_captain?*", async route => {
			const stage = phase, status = completed ? "completed" : "running";
			const response = await route.fetch(), body = await response.json() as ConversationPageDTO;
			const turn = body.recent_turns.find(turn => turn.turn_id === fixtureState.captainTurnId)!;
			expect(turn, "same current Turn as the tree reference").toBeDefined();
			turn.status = status;
			if (status === "completed") {
				turn.active_model_call_id = undefined;
				body.turn_interrupt = { available: false, reason: "interrupt_turn_unavailable" };
			}
			await hold("conversation", stage);
			await route.fulfill({ response, json: body }); reads.conversation++;
		});
		const refresh = () => { publishTargetUpdated(); publishCaptainConversationUpdated(); };
		const marker = page.locator('.tab-kind-captain .status-marker.is-animated');
		const chip = page.locator(".top-bar-page-actions .state-chip").first();
		const idle = async () => { await expect(chip).toHaveText("Idle"); await expect(chip).toBeInViewport(); await expect(marker).toHaveCount(0); };
		try {
			await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
			await expect(chip).toHaveText(/^running$/i); await expect(chip).toBeInViewport(); await expect(marker).toBeVisible();
			phase = "old"; refresh();
			await expect.poll(() => held.old.tree.length > 0 && held.old.conversation.length > 0).toBe(true);
			completed = true; phase = "terminal"; refresh();
			// Each query finishes its current read before refreshing. Let one old
			// read finish so its trailing terminal response can overtake the other
			// query's old snapshot, without waiting for the network timeout.
			release("old", first);
			await expect.poll(() => held.terminal[first].length).toBeGreaterThan(0);
			release("terminal", first);
			if (first === "tree") await expect(marker).toHaveCount(0);
			else await expect(chip).toHaveText("Idle");
			// Only one terminal response has arrived: record this temporary window.
			await test.info().attach("partial-read-window", { body: JSON.stringify({ first, chip: await chip.innerText(), animated: await marker.count() }), contentType: "application/json" });
			const other = first === "tree" ? "conversation" : "tree";
			expect(held.terminal[other]).toHaveLength(0);
			release("old", other);
			await expect.poll(() => held.terminal[other].length).toBeGreaterThan(0);
			release("terminal", other);
			await idle();
			phase = "refresh";
			for (let pass = 0; pass < 3; pass++) {
				const before = { ...reads }; refresh();
				await expect.poll(() => reads.tree > before.tree && reads.conversation > before.conversation).toBe(true);
				await idle();
			}
			if (first === "conversation") {
				await page.getByRole("button", { name: "Details", exact: true }).hover();
				await expect(chip).toBeInViewport();
				await page.screenshot({ path: join(EVIDENCE_DIR, `issue-7-${theme}-1200.png`) });
			}
		} finally {
			for (const stage of ["old", "terminal"] as const) for (const kind of ["tree", "conversation"] as const) release(stage, kind);
		}
	});
}

for (const theme of ["classic", "notebook"]) test(`reminder notice has no Set by action (${theme})`, async ({ page }, info) => {
	resetInteractionFixtureState();
	await installCaptainConversationFixture(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	await page.route("**/conversations/conversation_captain?*", async route => {
		const response = await route.fetch();
		const body = await response.json() as ConversationPageDTO;
		const seed = body.recent_turns.find(turn => turn.input_item)!;
		const at = seed.input_item!.created_at;
		const item: ConversationItemDTO = { ...seed.input_item!, item_id: "reminder_notice_item", accepted_command_id: undefined, producer_turn_id: undefined,
			body: { kind: "text", text: "Reminder: Check the build results", truncated: false, omitted_chars: 0, max_chars: 4000 },
			runtime_notice: { kind: "runtime_notice", commands: [], reminders: [{ notice_id: "notice_build", reminder_id: "reminder_build", note: "Check the build results", created_at: at, due_at: at, fired_at: at, delivered_at: at }] } };
		body.recent_turns = [{ ...seed, status: "completed", active_model_call_id: undefined, input_item: item, items: [], applied_inputs: [], dependencies: [] }];
		body.has_older_turns = false;
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const notice = page.locator('[data-reminder-ids="reminder_build"]');
	await expect(notice).toContainText("Check the build results");
	await expect(notice).toContainText("Reminder");
	await page.screenshot({ path: info.outputPath(`reminder-row-${theme}-1440.png`) });
	await expect(notice.getByRole("button", { name: "Set by", exact: true })).toHaveCount(0);
});

for (const theme of ["classic", "notebook"]) test(`Ended background is an independent top-level section (${theme})`, async ({ page }, info) => {
	resetInteractionFixtureState();
	await installCaptainConversationFixture(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	await page.route(`**/sessions/${SESSION_ID}/processes*`, async route => {
		const response = await route.fetch();
		const body = await response.json();
		expect(body.processes[0], "existing process fixture").toBeDefined();
		const running = body.processes[0];
		body.processes = [running, { ...running, process_ref: "process_ended_report", operation_id: "call_ended_report", command: "bun scripts/build-report.mjs", state: "exited", runtime_owner: "released", can_stop: false, end_reason: "exited", exit_code: 0 }];
		body.agents = []; body.running_count = 1; body.ended_total = 1; body.next_before = undefined;
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const background = page.locator('[data-tree-item-id="processes"]');
	const history = page.locator('[data-tree-item-id="processes:ended"]');
	await background.click();
	await expect(background).toHaveAttribute("aria-expanded", "false");
	await expect(history).toBeVisible();
	await expect(history).toHaveAccessibleName("Ended background");
	await history.click();
	const entry = page.locator('[data-background-id="process:call_ended_report"]');
	await expect(entry).toContainText("build-report.mjs");
	await expect(background).toHaveAttribute("aria-expanded", "false");
	await page.screenshot({ path: info.outputPath(`ended-history-${theme}-1440.png`) });
	const geometry = await page.evaluate(() => {
		const row = (selector: string) => document.querySelector<HTMLElement>(selector)!.closest<HTMLElement>(".tree-row")!;
		const padding = (element: HTMLElement) => parseFloat(getComputedStyle(element).paddingLeft);
		const history = row('[data-tree-item-id="processes:ended"]');
		const entry = row('[data-background-id="process:call_ended_report"]');
		return { headingStep: padding(history) - padding(row('[data-tree-item-id="processes"]')),
			historyStep: padding(entry) - padding(history), graphStep: padding(row('[data-tree-kind="graph"]')) - padding(row('[data-tree-item-id="graphs"]')),
			entryText: entry.querySelector(".tree-title")!.getBoundingClientRect().left, historyText: history.querySelector(".tree-title")!.getBoundingClientRect().left };
	});
	expect(geometry.headingStep).toBe(0);
	expect(geometry.graphStep).toBe(16);
	expect(geometry.historyStep).toBe(geometry.graphStep);
	expect(geometry.entryText).toBeGreaterThan(geometry.historyText);
});

for (const theme of ["classic", "notebook"]) test(`system notices keep hierarchical edges and verbatim arrow disclosures (${theme})`, async ({ page }, info) => {
	resetInteractionFixtureState();
	await installCaptainConversationFixture(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	const command = { notice_id: "ended_shell", process_ref: "process_shell", launching_operation_id: "call_shell", command: "bun scripts/build.mjs", outcome: "success" };
	const reminder = { notice_id: "due_reminder", reminder_id: "reminder_build", note: "Read notes/todo.md and report the remaining tasks to the user without changing any files", created_at: "2026-11-22T12:00:00Z", due_at: "2026-11-22T12:10:00Z", fired_at: "2026-11-22T12:10:00Z", delivered_at: "2026-11-22T12:10:01Z" };
	const agent = { agent_spawn_id: "spawn_review", child_actor_id: "actor_reviewer", child_conversation_id: "conversation_agent", child_turn_id: "turn_agent", child_status: "completed", task_text: "Review build output" };
	const sources: ConversationItemDTO["runtime_notice"][] = [
		{ kind: "runtime_notice", commands: [command], reminders: [] },
		{ kind: "agent_spawn_result", ...agent },
		{ kind: "flow_terminal", flow_run_id: FLOW_RUN_ID, graph_id: "graph_review", status: "succeeded" },
		{ kind: "runtime_notice", commands: [], reminders: [reminder] },
		{ kind: "runtime_notice", commands: [command], reminders: [reminder], agents: [agent] },
	];
	const originals = sources.map((source, index) => `[Runtime notice, not a user message]\nNotice ${index}: process_ref private_${index}\n  exact spacing <raw> & **literal**\n${source?.kind === 'runtime_notice' && source.reminders.length ? `${reminder.note}\n` : ''}Result retained.`);
	await page.route("**/conversations/conversation_captain?*", async route => {
		const response = await route.fetch(); const body = await response.json() as ConversationPageDTO;
		const seed = body.recent_turns.find(turn => turn.input_item)!;
		const items: ConversationItemDTO[] = sources.map((runtimeNotice, index) => ({
			...seed.input_item!, item_id: `review_notice_${index}`, item_ordinal: index + 1, item_kind: index === 0 ? "user_input" : "system", accepted_command_id: undefined, producer_turn_id: seed.turn_id,
			runtime_notice: runtimeNotice, body: { kind: "text", text: originals[index], truncated: false, omitted_chars: 0, max_chars: 4000 },
		}));
		items.push({ ...seed.input_item!, item_id: "alignment_reply", item_ordinal: 6, item_kind: "assistant_output", accepted_command_id: undefined, producer_turn_id: seed.turn_id,
			body: { kind: "text", text: "The reply shares its column with every notice heading.", truncated: false, omitted_chars: 0, max_chars: 4000 } });
		body.recent_turns = [{ ...seed, status: "completed", input_item_id: items[0].item_id, input_item: items[0], items: items.slice(1),
			applied_inputs: [], dependencies: [], active_model_call_id: undefined }];
		body.has_older_turns = false;
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const notices = page.locator(".message-list [data-runtime-notice]");
	await expect(notices).toHaveCount(5);
	await page.locator(".message-list").evaluate(element => { element.scrollTop = 0; });
	await page.screenshot({ path: info.outputPath(`aligned-notices-${theme}-1440.png`) });
	const bodyLeft = await conversationBodyLeft(page, theme);
	await expectLeft(page.locator('.conversation-turn.assistant .message-content p').first(), bodyLeft);
	for (const notice of await notices.all()) {
		await expectLeft(notice.locator('.eyebrow').first(), bodyLeft);
		await expectLeft(notice.locator('.conversation-notice-details'), bodyLeft + 16);
	}
	const actions = await notices.locator('.conversation-notice-source > button').evaluateAll(elements => elements.map(element => ({ left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right })));
	expect(Math.max(...actions.map(a => a.left)) - Math.min(...actions.map(a => a.left))).toBeLessThan(1);
	const noticeRight = (await notices.first().boundingBox())!.x + (await notices.first().boundingBox())!.width;
	expect(Math.abs(actions[0]!.right - (noticeRight - (theme === "notebook" ? 72 : 81)))).toBeLessThan(1);
	if (theme === "notebook") await expectLeft(page.locator('.composer .ordered-input-draft'), bodyLeft);
	for (const time of await page.locator('.conversation-turn-ended').all()) {
		const edge = await time.evaluate((element, notebook) => notebook ? element.getBoundingClientRect().right : element.getBoundingClientRect().left + parseFloat(getComputedStyle(element).paddingLeft), theme === 'notebook');
		expect(Math.abs(edge - bodyLeft)).toBeLessThan(1);
	}
	const reminders = notices.locator(".conversation-notice-reminder-group");
	await expect(reminders).toHaveCount(2);
	for (const reminder of await reminders.all()) {
		await expect(reminder.locator('details, summary')).toHaveCount(0);
		await expect(reminder.locator('.eyebrow')).toContainText('Reminder for Captain');
		await expect(reminder.locator('xpath=following-sibling::*[1]')).toHaveClass('conversation-notice-details');
	}
	await expect(notices.getByText(/^(Notice text|What the agent read)$/)).toHaveCount(0);
	for (const [index, notice] of (await notices.all()).entries()) {
		const details = notice.locator("details.conversation-notice-details");
		const summary = details.locator("summary");
		await expect(summary).toHaveText("Original notice");
		await expect(notice.getByRole("button", {name:"View notice"})).toHaveCount(0);
		const headingLeft = await notice.locator(".eyebrow").first().evaluate(el => el.getBoundingClientRect().left);
		for (const line of await notice.locator(".conversation-reminder-line").all()) {
			expect((await line.boundingBox())!.x - headingLeft).toBeGreaterThanOrEqual(15);
			await expect(line.locator(".conversation-reminder-time.muted")).toContainText("Due");
			await expect(line.locator("..")).toContainText("Reminder for Captain · Read notes/todo.md and report the…");
		}
		expect((await details.boundingBox())!.x - headingLeft).toBeGreaterThanOrEqual(15);
		const actions = await notice.locator(".conversation-notice-source > button").evaluateAll(elements => elements.map(el => el.getBoundingClientRect().left));
		if (actions.length > 1) expect(Math.max(...actions) - Math.min(...actions)).toBeLessThan(1);
		expect(await notice.innerText()).not.toContain("private_");
		await summary.focus(); await page.keyboard.press("Enter");
		await expect(details).toHaveAttribute("open", "");
		expect(await details.locator("pre").textContent()).toBe(originals[index]);
		await page.keyboard.press("Enter");
		await expect(details).not.toHaveAttribute("open", "");
		await expect(summary).toBeFocused();
		await expect(page.getByRole("dialog", {name:"Notice details"})).toHaveCount(0);
	}
});

for (const theme of ["classic", "notebook"]) test(`background task notices keep internal text in their detail (${theme})`, async ({ page }) => {
	resetInteractionFixtureState();
	await installCaptainConversationFixture(page);
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	const reference = `tool_invocation_${"private_reference_".repeat(8)}`;
	await page.route(`**/operations/${reference}_*`, route => { const id = new URL(route.request().url()).pathname.split("/").pop()!; const detail = shellOperationDetail(); detail.operation = { ...detail.operation, operation_id: id, tool_id: "tool:agent.spawn" }; detail.view = { kind: "agent", tool_invocation_id: id, tool_id: "tool:agent.spawn", operation_status: "finished", has_prompt: true, prompt_preview: { text: "Check retry recovery", truncated: false, omitted_chars: 0, max_chars: 100 }, spawn_state: "created", child_conversation_id: "conversation_agent", child_turn_id: "turn_agent", child_turn_status: "interrupted" }; return route.fulfill({json:detail}); });
	const raw = `[Runtime notice, not a user message] Nimbling (actor_id private_actor) ${reference}`;
	await page.route("**/conversations/conversation_captain?*", async route => {
		const response = await route.fetch(); const body = await response.json() as ConversationPageDTO;
		const seed = body.recent_turns.find(turn => turn.input_item)!;
		body.recent_turns = (["completed", "interrupted"] as const).map((status, index) => {
			const turnId = `notice_turn_${index}`;
			const item: ConversationItemDTO = { ...seed.input_item!, item_id: `notice_item_${index}`, item_ordinal: index + 1,
				accepted_command_id: undefined, producer_turn_id: undefined, body: { kind: "text", text: `${raw} ${status}`, truncated: false, omitted_chars: 0, max_chars: 4000 },
				runtime_notice: { kind: "agent_spawn_result", agent_spawn_id: `${reference}_${index}`, child_actor_id: "private_actor", child_conversation_id: "conversation_agent", child_turn_id: "turn_agent", child_status: status, task_text: index === 0 ? "Review transport failures" : "Check retry recovery" } };
			return { ...seed, turn_id: turnId, turn_ordinal: index + 1, status: "completed", retry_captain_turn_id: turnId, retry_ordinal: 0,
				input_item_id: item.item_id, input_item: item, items: [], applied_inputs: [], dependencies: [], active_model_call_id: undefined };
		});
		body.has_older_turns = false;
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const notices = page.locator('[data-runtime-notice="agent_spawn_result"]');
	await expect(notices).toHaveCount(2);
	expect(await notices.first().innerText()).toContain("Background task completed · Review transport failures");
	expect(await notices.last().innerText()).toContain("Background task interrupted · Check retry recovery");
	for (const notice of await notices.all()) {
		expect(await notice.innerText()).not.toContain("private_reference");
		expect(await notice.innerText()).not.toContain("[Runtime notice");
		await expect(notice.locator("details")).not.toHaveAttribute("open", "");
		await expect(notice.getByRole("button", { name: "Open detail", exact: true })).toBeVisible();
	}
	await page.screenshot({ path: join(EVIDENCE_DIR, `issue-9-${theme}-1200.png`) });
	await page.screenshot({ path: join(EVIDENCE_DIR, `fix6-1-${theme}-1200.png`) });
	await notices.last().locator("details > summary").click();
	expect(await notices.last().locator("details pre").textContent()).toBe(`${raw} interrupted`);
	await page.screenshot({ path: join(EVIDENCE_DIR, `fix6-2-${theme}-1200.png`) });
	await notices.last().locator("details > summary").click();
	const navigation = page.waitForRequest(request => {
		const url = new URL(request.url());
		return url.pathname.endsWith(`/operations/${reference}_1`);
	});
	await notices.last().getByRole("button", { name: "Open detail", exact: true }).click();
	await navigation;
	await expect(page.locator(".operation-detail-page")).toBeVisible();
});

for (const theme of ["classic", "notebook"]) test(`background command notices name the command and its outcome (${theme})`, async ({ page }) => {
	resetInteractionFixtureState();
	await installCaptainConversationFixture(page);
	await page.setViewportSize({ width: 1200, height: 800 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	await page.route("**/conversations/conversation_captain?*", async route => {
		const response = await route.fetch(); const body = await response.json() as ConversationPageDTO;
		const seed = body.recent_turns.find(turn => turn.input_item)!;
		body.recent_turns = (["success", "failure", "cancelled"] as const).map((outcome, index) => {
			const turnId = `command_notice_turn_${index}`;
			const item: ConversationItemDTO = { ...seed.input_item!, item_id: `command_notice_item_${index}`, item_ordinal: index + 1,
				accepted_command_id: undefined, producer_turn_id: undefined,
				body: { kind: "text", text: `[Runtime notice, not a user message] private_process_${index} full command result`, truncated: false, omitted_chars: 0, max_chars: 4000 },
				runtime_notice: { kind: "runtime_notice", reminders: [], commands: [{ notice_id: `command_${index}`, process_ref: `private_process_${index}`, launching_operation_id: `operation_${index}`, command: `cd /work && JOB=1 exec bun scripts/${["build", "check", "watch"][index]}.mjs --checkpoint 8`, outcome }] } };
			return { ...seed, turn_id: turnId, turn_ordinal: index + 1, status: "completed", retry_captain_turn_id: turnId, retry_ordinal: 0,
				input_item_id: item.item_id, input_item: item, items: [], applied_inputs: [], dependencies: [], active_model_call_id: undefined };
		});
		body.has_older_turns = false;
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const notices = page.locator('[data-runtime-notice="runtime_notice"]');
	await expect(notices).toHaveCount(3);
	for (const [index, word] of ["finished", "failed", "stopped"].entries()) {
		await expect(notices.nth(index).locator(".eyebrow")).toContainText(`Background command ${word} · ${["build", "check", "watch"][index]}.mjs`);
		await expect(notices.nth(index).locator("details > summary")).toBeVisible();
		await expect(notices.nth(index).locator("details")).not.toHaveAttribute("open", "");
		expect(await notices.nth(index).innerText()).not.toContain("private_process");
		expect(await notices.nth(index).innerText()).not.toContain("Runtime notice ·");
	}
	await page.screenshot({ path: join(EVIDENCE_DIR, `fix6-4-${theme}-1200.png`) });
	await notices.first().locator("details > summary").click();
	await expect(notices.first().locator("details pre")).toContainText("private_process_0 full command result");
});

for (const theme of ["classic", "notebook"]) for (const width of [1440, 1200]) {
	test(`concise shell scenes (${theme}, ${width})`, async ({ page }) => {
		test.setTimeout(testTime(60000));
		resetInteractionFixtureState();
		await installCaptainConversationFixture(page);
		await page.setViewportSize({ width, height: 900 });
		await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
		let showNotices = false;
		await page.route(`**/sessions/${SESSION_ID}/elements/tree*`, async route => {
			const response = await route.fetch();
			const body = await response.json();
			const node = body.nodes.find((node: { element_id: string }) => node.element_id === "element_hidden_teammate");
			node.label = "Developer";
			node.target_ref.teammate_id = "developer";
			node.page_ref = { page_kind: "teammate", element_id: node.element_id, target_ref: node.target_ref };
			await route.fulfill({ response, json: body });
		});
		await page.route(`**/sessions/${SESSION_ID}/teammates/developer`, async route => {
			const response = await route.fetch();
			const body = await response.json();
			body.teammate.runtime_actor = { actor_id: "actor_research", actor_kind: "teammate", lifecycle: "active", primary_conversation_id: "conversation_agent", created_at: "2026-06-02T04:00:00Z", updated_at: "2026-06-02T04:00:00Z" };
			await route.fulfill({ response, json: body });
		});
		await page.route(`**/sessions/${SESSION_ID}/queue/items/*/edit?*`, route => {
			const url = new URL(route.request().url());
			return route.fulfill({ json: { status: "ok", kind: "queue_edit", session_id: SESSION_ID, queue_scope: url.searchParams.get("queue_scope"), snapshot_event_seq: Number(url.searchParams.get("expected_snapshot_event_seq")), command_id: decodeURIComponent(url.pathname.split("/").at(-2)!), input_item_id: "message_captain_queue_2", queue_seq: 1, effective_position: 1, input_content: { parts: [{ type: "text", text: "Second queued prompt" }] }, images: [] } });
		});
		await page.route("**/conversations/conversation_*", async route => {
			const url = new URL(route.request().url());
			if (!showNotices || !/\/conversations\/conversation_(captain|agent)$/.test(url.pathname)) return route.fallback();
			const response = await route.fetch();
			const body = await response.json() as ConversationPageDTO;
			if (body.conversation_id === "conversation_captain") body.conversation.model_selection = captainModel;
			else if (!url.searchParams.has("node_run_id")) {
				body.conversation.owner = { kind: "actor", actor_id: "actor_research", actor_kind: "teammate", teammate_id: "developer", lifecycle: "active" };
				delete body.conversation.graph_ai_node_target;
			}
			const original = body.recent_turns.find(turn => turn.input_item);
			if (!original?.input_item) throw new Error("Captain fixture has no opening input");
			const command = { notice_id: "notice_command", process_ref: "process_1", launching_operation_id: "call_1" };
			const reminder = { notice_id: "notice_alarm", reminder_id: "reminder_1", note: "Check inventory", created_at: original.input_item.created_at, due_at: original.input_item.created_at, fired_at: original.input_item.created_at, delivered_at: original.input_item.created_at };
			const notices: ConversationItemDTO["runtime_notice"][] = [
				{ kind: "runtime_notice", commands: [command], reminders: [] },
				{ kind: "runtime_notice", commands: [], reminders: [reminder] },
				{ kind: "flow_terminal", flow_run_id: FLOW_RUN_ID, graph_id: "graph_1", status: "unknown" },
				{ kind: "runtime_notice", commands: [command], reminders: [reminder] },
			];
			body.recent_turns = notices.map((notice, index) => {
				const input = { ...original.input_item!, item_id: index === 0 ? original.input_item!.item_id : `shell_notice_${index}`, item_ordinal: index + 1, accepted_command_id: undefined, runtime_notice: notice, body: { kind: "text" as const, text: `[Runtime notice, not a user message] ${"Full result detail. ".repeat(15)} search-only-tail-${index}`, truncated: false, omitted_chars: 0, max_chars: 4000 } };
				const turnId = index === 0 ? original.turn_id : `shell_turn_${index}`;
				return { ...original, turn_id: turnId, retry_captain_turn_id: turnId, retry_ordinal: 0, turn_ordinal: index + 1, input_item_id: input.item_id, input_item: input, items: [], applied_inputs: [] };
			});
			await route.fulfill({ response, json: body });
		});
		const shot = async (scene: string) => {
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
			await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `shell-${theme}-${width}-${scene}.png`) });
		};
		await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
		await expect(page.getByText("Captain request accepted", { exact: true })).toBeVisible();
		await expect(page.getByRole("region", { name: "Needs attention", exact: true })).toHaveCount(0);
		await expect(page.locator(".live-pill")).toHaveCount(0);
		await shot("captain-no-attention");
		await page.getByRole("button", { name: "Details", exact: true }).click();
		await expect(page.locator(".conversation-header-details:visible")).toBeVisible();
		await expect(page.locator(".conversation-header-details:visible .agent-model-badge")).toContainText("Sol");
		await shot("captain-details");
		await page.keyboard.press("Escape");
		fixtureState.heldQueueScopes = ["conversation:conversation_captain", "session:flow"];
		fixtureState.stopActions = [stopAction({ held_queues: fixtureState.heldQueueScopes.map(scope => heldQueue(scope)) })];
		fixtureState.noticesAwaitingNextMessage = 3;
		showNotices = true;
		await page.reload();
		await expect(page.getByRole("region", { name: "Needs attention", exact: true })).toContainText("2 queues on hold");
		await expect(page.getByRole("region", { name: "Needs attention", exact: true })).toContainText("3 results waiting");
		await shot("captain-attention");
		await page.locator('[data-tree-kind="teammate"]').filter({ hasText: "Developer" }).click();
		await expect(page.locator(".teammate-conversation-page")).toBeVisible();
		await page.getByRole("button", { name: "Messages", exact: true }).click();
		const messages = page.getByRole("dialog", { name: "Messages in this conversation" });
		await expect(messages.locator(".conversation-input-entry-text")).toHaveText(["Command result available", "Alarm: Check inventory", "FlowRun unknown", "Background updates (2)"]);
		await shot("messages");
		await messages.getByRole("searchbox", { name: "Filter messages" }).fill("search-only-tail-0");
		const entry = messages.locator(".conversation-input-entry");
		await expect(entry).toHaveCount(1);
		const originalId = await entry.getAttribute("data-item-id");
		await entry.click();
		await expect(page.locator(`.conversation-jump-target[data-item-id="${originalId}"]`)).toBeVisible();
		fixtureState.showAiConversationRuntime = true;
		fixtureState.aiInputQuestionnaire = true;
		await openAINodeHarness(page);
		await page.locator(".tab-kind-graph").getByRole("tab").click();
		const graph = page.locator('[data-tree-kind="graph"]').first().locator("xpath=..");
		const expand = graph.getByRole("button", { name: "Expand", exact: true });
		if (await expand.count()) await expand.click();
		await expect(page.locator('[data-tree-kind="graph_variable"]').first()).toHaveAttribute("title", /joke_index.*number/);
		await shot("variables");
		await page.locator('[data-tree-kind="teammate"]').filter({ hasText: "Developer" }).click();
		await expect(page.locator(".teammate-conversation-page")).toBeVisible();
		await page.getByRole("button", { name: "Details", exact: true }).click();
		await shot("teammate");
		await page.keyboard.press("Escape");
		showNotices = false;
		await page.reload();
		await openAINodeHarness(page);
		await expect(page.locator(".questionnaire-form")).toBeVisible();
		const questionLeft = await conversationBodyLeft(page, theme);
		await expectLeft(page.locator('.questionnaire-form .input-request-hint'), questionLeft);
		for (const source of await page.locator('.conversation-segment-label').all()) await expectLeft(source, questionLeft);
		await shot("questionnaire");
		showNotices = false;
		fixtureState.captainQueueNeedsRecovery = true;
		fixtureState.stopActions = [];
		fixtureState.heldQueueScopes = [];
		fixtureState.noticesAwaitingNextMessage = 0;
		await page.reload();
		await page.locator('[data-tree-kind="captain"]').click();
		await expect(page.getByText("First queued prompt", { exact: true })).toBeVisible();
		const queue = page.getByRole("region", { name: "Queued inputs", exact: true });
		await expectLeft(queue.locator('header > strong'), await conversationBodyLeft(page, theme));
		await expect(queue.getByRole("button", { name: "Hold queue", exact: true })).toBeVisible();
		await expect(queue.getByRole("button", { name: "Guide", exact: true }).first()).toBeVisible();
		await expect(queue.getByRole("button", { name: "Run now", exact: true }).first()).toBeVisible();
		await shot("queue-actions");
		await queue.getByRole("button", { name: "Edit", exact: true }).first().click();
		await expect(page.getByText("Edit queued input", { exact: true })).toBeVisible();
		await shot("queue-edit");
	});
}

for (const theme of ["classic", "notebook"]) test(`Captain Details fits its content (${theme})`, async ({ page }) => {
	resetInteractionFixtureState();
	await installCaptainConversationFixture(page);
	await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await expect(page.getByText("UI connected", { exact: true })).toHaveCount(0);
	const stop = page.getByTestId("session-stop"), kill = page.getByTestId("session-kill");
	const neutral = await kill.evaluate(button => getComputedStyle(button).color);
	await kill.hover();
	await expect.poll(() => kill.evaluate(button => getComputedStyle(button).color)).not.toBe(neutral);
	await stop.focus();
	await page.keyboard.press("Tab");
	await expect(kill).toBeFocused();
	expect(await kill.evaluate(button => getComputedStyle(button).outlineStyle)).not.toBe("none");
	await page.getByRole("button", { name: "Details", exact: true }).click();
	const details = page.locator(".conversation-header-details:visible");
	await expect(details).toBeVisible();
	expect((await details.boundingBox())!.width).toBeLessThan(400);
	await expect(details.locator(".agent-model-badge")).toContainText("Sol");
	await page.keyboard.press("Escape");
	await expect(details).toHaveCount(0);
});

test("keeps one current Stop FlowRun on the Flow row of the Session tree while Graph and exact AINode tabs remain independent", async ({ page }) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const controls = page.getByRole("region", { name: "Session execution" });
	const flowStop = page.getByTestId("tree-flow-stop");
	await expect(flowStop).toBeEnabled();
	await expect(controls.getByRole("button", { name: "Stop FlowRun", exact: true })).toHaveCount(0);
	const before = await controls.boundingBox();
	await expect(page.getByText("UI connected", { exact: true })).toHaveCount(0);
	await openAINodeHarness(page);
	const graphTab = page.locator(".tab-kind-graph").getByRole("tab");
	const aiTab = page.locator(AI_NODE_TAB).getByRole("tab");
	await expect(graphTab).toHaveAttribute("aria-selected", "false");
	await expect(aiTab).toHaveAttribute("aria-selected", "true");
	await expect(page.getByRole("button", { name: /^Back to (FlowRun|ULOG|Build)/ })).toHaveCount(0);
	await expect(page.locator(".main-panel").getByRole("button", { name: /Stop (Run|FlowRun)/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Stop FlowRun", exact: true })).toHaveCount(1);
	expect((await controls.boundingBox())?.y).toBe(before?.y);
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "fixed-controls-ai-tab-desktop.png") });

	await graphTab.click();
	const plan = page.locator(".react-flow__node", { hasText: "Plan graph" });
	await expect(plan.locator(".graph-node.selected")).toBeVisible();
	await page.getByTestId("graph-canvas").getByRole("button", { name: "Zoom in", exact: true }).click();
	const viewport = await page.locator(".react-flow__viewport").getAttribute("style");
	if (!viewport) throw new Error("Graph viewport transform is missing");
	const inspector = page.locator(".graph-inspector");
	await page.setViewportSize({ width: 1200, height: 400 });
	await inspector.getByRole("button", { name: "Expand inspector", exact: true }).click();
	// The task sits in the Inspector's Task tab (the Inspector opens on Result).
	await inspector.getByRole("tab", { name: "Task", exact: true }).click();
	await inspector.locator("details").first().locator("summary").click();
	await expect(inspector.locator("details").first()).toHaveAttribute("open", "");
	await inspector.evaluate(element => { element.scrollTop = 80; });
	const scrollTop = await inspector.evaluate(element => element.scrollTop);
	expect(scrollTop).toBeGreaterThan(0);
	await aiTab.click();
	await expect(aiTab).toHaveAttribute("aria-selected", "true");
	// The node's conversation is one tab named after the node (Run/Attempt live in the Graph Inspector now).
	await expect(aiTab).toHaveAccessibleName(/^Plan graph/);
	await expect(page.locator(AI_NODE_TAB)).toHaveCount(1);
	fixtureState.aiNodeStatus = "succeeded";
	publishFlowTimelineUpdated();
	await expect(aiTab).toHaveAccessibleName(/ended/);
	await expect(flowStop).toBeEnabled();
	await graphTab.click();
	await expect(page.locator(".react-flow__viewport")).toHaveAttribute("style", viewport);
	await expect(plan.locator(".graph-node.selected")).toBeVisible();
	await expect(page.locator(".graph-stage")).toHaveClass(/expanded-inspector/);
	await expect(inspector.locator("details").first()).toHaveAttribute("open", "");
	await expect.poll(() => inspector.evaluate(element => element.scrollTop)).toBe(scrollTop);
	await inspector.getByRole("button", { name: "Restore split view", exact: true }).click();
	await page.setViewportSize({ width: 1200, height: 800 });

	await openFlowRun(page);
	await expect(page.locator(".tree-flow-stop-control")).toHaveAttribute("data-flow-run-id", FLOW_RUN_ID);
	await flowStop.click();
	await waitForCommand("flow_run.cancel");
	fixtureState.flowStatus = "cancelled";
	publishFlowTimelineUpdated();
	await expect(page.getByRole("button", { name: "Stop FlowRun", exact: true })).toHaveCount(0);
	expect(fixtureState.commandInvocations.map(command => command.commandType)).toEqual(["flow_run.cancel"]);
});

test("keeps the compact AINode header and shell controls usable at a narrow width", async ({ page }) => {
	resetInteractionFixtureState();
	await page.setViewportSize({ width: 760, height: 820 });
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openAINodeHarness(page);
	await expect(page.locator(".top-bar .conversation-header-toggle")).toBeVisible();
	await expect(page.locator(`${AI_NODE_TAB} .tab-label`)).toBeVisible();
	expect((await page.locator(`${AI_NODE_TAB} .tab-label`).boundingBox())?.width).toBeGreaterThanOrEqual(64);
	await expect(page.getByRole("button", { name: "Pause Session", exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "Stop FlowRun", exact: true })).toBeVisible();
	await expect(page.getByRole("combobox", { name: "Switch tab", exact: true }).locator("option").filter({ hasText: "Plan graph" })).toHaveCount(1);
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", "fixed-controls-ai-tab-narrow.png") });
	await page.locator(".tab-kind-graph").getByRole("tab", { name: new RegExp(GRAPH_NAME) }).click();
	await expect(page.getByTestId("graph-canvas")).toBeVisible();
});


for (const theme of ["classic", "notebook"]) test(`full labels and tab edge hints (${theme})`, async ({ page }) => {
 resetInteractionFixtureState();
 await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
 await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
 await openAINodeHarness(page);
 const tab = page.locator(AI_NODE_TAB).getByRole("tab");
 await expect(tab).toHaveAttribute("title", /Plan graph/);
 await page.locator(".tab-kind-graph").getByRole("tab").click();
 const node = page.locator(".graph-node-title", {hasText:"Plan graph"});
 await expect(node).toHaveAttribute("title", "Plan graph");
 const graphRow = page.locator('[data-tree-kind="graph"]').first();
 const group = graphRow.locator('xpath=..');
 const expand = group.getByRole("button", {name:"Expand",exact:true});
 if (await expand.count()) await expand.click();
 const variable = page.locator('[data-tree-kind="graph_variable"]').first();
 await expect(variable).toBeVisible();
 await expect(variable).toHaveAttribute("title", /joke_index.*number/);
 await expect(variable.locator(".tree-variable-type")).toHaveCount(0);
 const strip = page.locator('.tab-strip');
 await expect(strip).toHaveAttribute("data-hidden-left", "false");
 await strip.evaluate(element => { element.style.flex = "none"; element.style.width = "180px"; });
 await expect.poll(() => strip.evaluate(element => element.scrollWidth > element.clientWidth + 2)).toBe(true);
 // ResizeObserver reveals the selected Graph tab on the next animation frame.
 // Let that automatic scroll and its edge update finish before scrolling manually.
 await expect.poll(() => strip.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
 await expect(strip).toHaveAttribute("data-hidden-left", "true");
 await strip.evaluate(element => { element.scrollLeft = 0; });
 await expect(strip).toHaveAttribute("data-hidden-left", "false");
 await expect(strip).toHaveAttribute("data-hidden-right", "true");
 const startMask = await strip.evaluate(element => getComputedStyle(element).maskImage);
 expect(startMask).toContain("linear-gradient");
 await strip.evaluate(element => { element.scrollLeft = (element.scrollWidth-element.clientWidth)/2; });
 await expect(strip).toHaveAttribute("data-hidden-left", "true");
 await expect(strip).toHaveAttribute("data-hidden-right", "true");
 await strip.evaluate(element => { element.scrollLeft = element.scrollWidth; });
 await expect(strip).toHaveAttribute("data-hidden-left", "true");
 await expect(strip).toHaveAttribute("data-hidden-right", "false");
 await strip.evaluate(element => { element.style.width = "2000px"; });
 await expect(strip).toHaveAttribute("data-hidden-left", "false");
 await expect(strip).toHaveAttribute("data-hidden-right", "false");
 expect(await strip.evaluate(element => getComputedStyle(element).maskImage)).toBe("none");
});

// Settings use DTO fixtures: no product host or provider is needed for these UI states.
function settingsFixture(): import("../../../../server/settings/settingsContracts").SettingsReadDTO {
	const fields: import("../../../../server/settings/settingsContracts").SettingsFieldDTO[] =
		[];
	for (const [role, label] of [
		["captain_graph_generator", "Default agent"],
		["flow_runtime", "Default AINode"],
		["nimbling_agent", "Nimbling agent"],
	]) {
		for (const [name, suffix, value, description, options] of [
			[
				"provider_id",
				"provider",
				"openai",
				"Choose the provider for this role.",
				[{ value: "openai", label: "openai" }],
			],
			[
				"model_id",
				"model",
				"gpt-6.1-sol",
				"Used by Captain and by every Teammate, in its own chat and in Graph nodes, unless the Teammate sets its own model.",
				[
					{ value: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
					{ value: "gpt-6-astra", label: "GPT-6 Astra" },
				],
			],
			[
				"reasoning_effort",
				"effort",
				"high",
				"Reasoning effort for this role. Reset to inherit the provider default.",
				[
					{ value: "high", label: "High" },
					{ value: "xhigh", label: "X High" },
				],
			],
		] as const) {
			const explicit = name !== "provider_id";
			fields.push({
				key: `models.${role}.${name}`,
				label: `${label} ${suffix}`,
				description,
				section: "models",
				type: "string",
				default_value: value,
				global_value: explicit ? value : undefined,
				effective_value: value,
				global_effective_value: value,
				global_inherited_value: value,
				project_inherited_value: value,
				source: explicit ? "global" : "default",
				options: [...options],
			});
		}
	}
	return {
		status: "ok",
		scopes: {
			global: {
				path: "/fixture/global/config.json",
				exists: true,
				revision: "g1",
			},
			project: {
				path: "/fixture/project/config.json",
				exists: true,
				revision: "p1",
			},
		},
		fields,
		restart_required: false,
		runtime: {
			state: "applied",
			active_revisions: { global: "g1", project: "p1" },
			apply_supported: true,
		},
	};
}

async function settingsRoutes(page: import("@playwright/test").Page) {
	let data = settingsFixture();
	const writes: string[] = [];
	const failures = { save: false, apply: false };
	await page.route(
		/\/settings(?:\/(?:global|project|apply))?$/,
		async (route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			if (request.method() !== "GET") {
				writes.push(path);
				const applying = path.endsWith("/apply");
				if (applying ? failures.apply : failures.save) {
					// The client also treats an error DTO as a failure on a successful transport.
					await route.fulfill({
						json: {
							status: "error",
							message: applying
								? "Apply fixture failed"
								: "Save fixture failed",
						},
					});
					return;
				}
				if (applying)
					data = {
						...data,
						restart_required: false,
						runtime: {
							...data.runtime!,
							state: "applied",
							active_revisions: {
								global: data.scopes.global.revision,
								project: data.scopes.project.revision,
							},
						},
					};
				else {
					const scope = path.endsWith("/project") ? "project" : "global";
					const body = request.postDataJSON();
					expect(body.revision).toBe(data.scopes[scope].revision);
					data = {
						...data,
						scopes: {
							...data.scopes,
							[scope]: { ...data.scopes[scope], revision: `${scope}2` },
						},
						restart_required: true,
						runtime: { ...data.runtime!, state: "pending" },
						fields: data.fields.map((field) => {
							const change = body.changes.find(
								(entry: { key: string }) => entry.key === field.key,
							);
							return change
								? {
										...field,
										[`${scope}_value`]: change.value,
										effective_value: change.value,
										...(scope === "global"
											? {
													global_effective_value: change.value,
													project_inherited_value: change.value,
												}
											: {}),
									}
								: field;
						}),
					};
				}
			}
			await route.fulfill({ json: data });
		},
	);
	return { writes, failures };
}

for (const theme of ["classic", "notebook"] as const)
	for (const width of [1440, 1200]) {
		test(`simplifies Settings actions: ${theme} ${width}`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await page.addInitScript(
				(choice) => localStorage.setItem("nimblings:theme", choice),
				theme,
			);
			const { writes } = await settingsRoutes(page);
            await page.route(`**/operations/${MOVABLE_CALL_ID}`, async (route) => {
                const detail = shellOperationDetail();
                detail.operation = {...detail.operation, operation_id: MOVABLE_CALL_ID,
                    target_ref: {kind: "operation", session_id: SESSION_ID, operation_id: MOVABLE_CALL_ID}};
                if (detail.view.kind === "shell") {
                    detail.view = {...detail.view, tool_invocation_id: MOVABLE_CALL_ID, command: "sleep 100",
                        process: detail.view.process ? {...detail.view.process, origin_tool_invocation_id: MOVABLE_CALL_ID, command: "sleep 100"} : undefined};
                }
                await route.fulfill({json: detail});
            });
			fixtureState.captainMovableCall = "shell";
			await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
			if (theme === "classic") {
				const tool = page.locator('[data-tool-invocation-id="tool_invocation_captain_movable"]');
				await expect(tool).toBeVisible();
				await expect(tool.getByRole("button", {name: /^Expand /})).toBeVisible();
				await tool.getByRole("button", {name: /^Expand /}).click();
				await expect(tool.locator(".transcript-tool-detail")).toContainText("server ready");
				await page.screenshot({
					path: join(
						EVIDENCE_DIR,
						"screenshots",
						`${theme}-${width}-captain-tool-expanded.png`,
					),
				});
			}
			await page.getByRole("button", { name: "Settings", exact: true }).click();
			const status = page.getByRole("status", {
				name: "Settings application status",
			});
			const button = (name: string) =>
				page.getByRole("button", { name, exact: true });
			await expect(status).toHaveText("Global settings · saved and applied");
			for (const name of ["Save", "Discard", "Apply"])
				await expect(button(name)).toHaveCount(0);
			await expect(
				page.getByText("/fixture/global/config.json", { exact: true }),
			).toBeHidden();
			await page.getByText("Where is this saved?", { exact: true }).focus();
			await page.keyboard.press("Enter");
			await expect(
				page.getByText("/fixture/global/config.json", { exact: true }),
			).toBeVisible();
			await page.keyboard.press("Enter");
			await expect(page.locator(".settings-source-default")).toHaveCount(0);
			const explicit = page.locator(
				'[data-setting-key="models.captain_graph_generator.model_id"]',
			);
			await expect(explicit.locator(".settings-source")).toHaveText("Global");
			await expect(
				explicit.getByRole("button", { name: "Reset Default agent model" }),
			).toBeEnabled();
			await page.getByLabel("Search settings").blur();
			await page.screenshot({
				path: join(
					EVIDENCE_DIR,
					"screenshots",
					`${theme}-${width}-settings.png`,
				),
			});
			await page
				.getByLabel("Default agent effort", { exact: true })
				.selectOption("xhigh");
			await expect(status).toHaveText("Global settings · 1 unsaved change");
			await expect(button("Save")).toBeEnabled();
			await expect(button("Discard")).toBeEnabled();
			await expect(button("Apply")).toHaveCount(0);
			await page.screenshot({
				path: join(
					EVIDENCE_DIR,
					"screenshots",
					`${theme}-${width}-settings-unsaved.png`,
				),
			});
			await button("Save").click();
			await expect(status).toHaveText(
				"Global settings · saved, not applied yet — Apply to use them in this project",
			);
			await expect(button("Save")).toHaveCount(0);
			await expect(button("Discard")).toHaveCount(0);
			await expect(button("Apply")).toBeEnabled();
			await page.screenshot({
				path: join(
					EVIDENCE_DIR,
					"screenshots",
					`${theme}-${width}-settings-saved-not-applied.png`,
				),
			});
			await page.getByRole("button", { name: /^Project(?: Unsaved changes)?$/ }).click();
			await page
				.getByLabel("Default agent effort source", { exact: true })
				.selectOption("override");
			await page.getByRole("button", { name: "Global", exact: true }).click();
			await expect(button("Save")).toHaveCount(0);
			await expect(button("Apply")).toBeDisabled();
			await expect(button("Apply")).toHaveAccessibleDescription(
				"Save or discard all unsaved changes before applying",
			);
			await expect(
				page.getByText("Save or discard all unsaved changes before applying", {
					exact: true,
				}),
			).toBeVisible();
			await expect(status).toHaveText(
				"Global settings · saved, not applied yet — Apply to use them in this project",
			);
			await page.getByRole("button", { name: /^Project(?: Unsaved changes)?$/ }).click();
			await button("Discard").click();
			await page
				.locator(".settings-nav-item", { hasText: "Appearance" })
				.click();
			await page
				.getByLabel(theme === "classic" ? "Notebook" : "Classic", {
					exact: false,
				})
				.check();
			await expect(page.locator("html")).toHaveAttribute(
				"data-theme",
				theme === "classic" ? "notebook" : "classic",
			);
			for (const name of ["Save", "Discard", "Apply"])
				await expect(button(name)).toHaveCount(0);
			expect(writes).toEqual(["/settings/global"]);
			expect(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			).toBe(true);
		});
	}

test("keeps Settings save and apply failures visible and retains edits for retry", async ({
	page,
}) => {
	const { writes, failures } = await settingsRoutes(page);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page
		.getByLabel("Default agent effort", { exact: true })
		.selectOption("xhigh");
	failures.save = true;
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByRole("alert")).toHaveText("Save fixture failed");
	await expect(
		page.getByLabel("Default agent effort", { exact: true }),
	).toHaveValue("xhigh");
	await expect(
		page.getByRole("button", { name: "Save", exact: true }),
	).toBeEnabled();
	failures.save = false;
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(
		page.getByRole("button", { name: "Save", exact: true }),
	).toHaveCount(0);
	failures.apply = true;
	await page.getByRole("button", { name: "Apply", exact: true }).click();
	await expect(page.getByRole("alert")).toHaveText("Apply fixture failed");
	await expect(
		page.getByRole("button", { name: "Apply", exact: true }),
	).toBeEnabled();
	await expect(
		page.getByRole("status", { name: "Settings application status" }),
	).toContainText("saved, not applied yet");
	failures.apply = false;
	await page.getByRole("button", { name: "Apply", exact: true }).click();
	await expect(
		page.getByRole("status", { name: "Settings application status" }),
	).toHaveText("Global settings · saved and applied");
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "Apply", exact: true }),
	).toHaveCount(0);
	expect(writes).toEqual([
		"/settings/global",
		"/settings/global",
		"/settings/apply",
		"/settings/apply",
	]);
});

// Book recording regressions: use the real client with the existing AppServer DTO fixtures.
for (const theme of ["classic", "notebook"]) for (const width of [1440, 1200]) {
 test(`book page text and navigation (${theme}, ${width})`, async ({ page }) => {
  resetInteractionFixtureState();
  await installCaptainConversationFixture(page);
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
  const correction = "[Runtime notice correction, not a user message]\nCorrection to the earlier runtime notice about your background command process_tool_invocation_private (your tool call call_private).\nCommand: sh scripts/wordcount.sh\nIts end after the stop was confirmed.\nThis updates the earlier uncertainty about whether the process has ended; it does not change the recorded command result.";
  await page.route("**/conversations/conversation_captain?*", async route => {
   const response = await route.fetch(), body = await response.json() as ConversationPageDTO;
   body.conversation.model_selection = captainModel;
   const turn = body.recent_turns[0], item = turn.input_item!;
   turn.items = [
    { ...item, item_id: "book-correction", item_kind: "system", producer_turn_id: turn.turn_id, accepted_command_id: undefined,
     body: { kind: "text", text: correction, parts: [{ type: "text", text: correction }], truncated: false, omitted_chars: 0, max_chars: 4000 } },
    ...Array.from({ length: 9 }, (_, index): ConversationItemDTO => ({
     ...item, item_id: `book-stop-${index}`, item_ordinal: index + 3, item_kind: "tool_call", producer_turn_id: turn.turn_id, accepted_command_id: undefined, body: { kind: "none" },
     tool: { tool_invocation_id: `book-stop-${index}`, tool_id: "tool:shell.stop", operation_status: "finished", outcome: "success", detail_availability: "available",
      operation_ref: { kind: "operation", session_id: SESSION_ID, operation_id: `book-stop-${index}` },
      ...(index === 1 ? {} : { detail: { kind: "json" as const, value: { process_ref: "process_shell_ready" }, omitted: false, omitted_chars: 0, omitted_records: 0 } }),
      operation: { ...shellOperationDetail().operation, operation_id: `book-stop-${index}`, operation_kind: "tool", tool_id: "tool:shell.stop", title: "Shell Stop", compact_target: undefined, summary: "Shell Stop succeeded.", operation_status: "finished", outcome: "success", target_ref: { kind: "operation", session_id: SESSION_ID, operation_id: `book-stop-${index}` } },
     },
    })),
   ];
   await route.fulfill({ response, json: body });
  });
  await page.route(`**/sessions/${SESSION_ID}/operations/book-stop-*`, async route => {
   const data = shellOperationDetail(), id = new URL(route.request().url()).pathname.split("/").at(-1)!;
   await route.fulfill({ json: { ...data, operation: { ...data.operation, operation_id: id, operation_kind: "tool", tool_id: "tool:shell.stop", title: "Shell Stop", compact_target: undefined }, detail_kind: "tool", view: { kind: "tool", tool_id: "tool:shell.stop", tool_invocation_id: id, operation_status: "finished", input_value: { arguments_json: { process_ref: id === "book-stop-1" ? "book-older-command" : "process_shell_ready" } } } } });
  });
  await page.route(`**/sessions/${SESSION_ID}/processes*`, async route => {
   const response = await route.fetch(), body = await response.json();
   const base = body.processes[0];
   const ended = { ...base, state: "exited", end_reason: "exited", runtime_owner: "released", can_stop: false, ended_at: "2026-06-02T08:01:00Z", exit_code: 0 };
   const older = new URL(route.request().url()).searchParams.has("before");
   body.processes = [base, ...(older
    ? [{ ...ended, process_ref: "book-older-command", operation_id: "book-older-launch", command: "python3 scripts/book-check.py" }]
    : Array.from({ length: 10 }, (_, index) => ({ ...ended, process_ref: `book-newer-${index}`, operation_id: `book-launch-${index}`, command: `echo newer-${index}` })))];
   body.ended_total = 11; body.running_count = 1; body.next_before = older ? undefined : "book-older-page";
   await route.fulfill({ response, json: body });
  });
  await page.route(`**/sessions/${SESSION_ID}/elements/tree*`, async route => {
   const response = await route.fetch(), body = await response.json();
   const original = body.nodes.find((node: { element_id: string }) => node.element_id === "element_hidden_teammate");
   body.nodes = body.nodes.filter((node: { element_id: string }) => node.element_id !== original.element_id);
   for (const [index, label] of ["Checker", "Editor", ...Array.from({ length: 28 }, (_, i) => `Book reviewer ${i + 1}`)].entries()) body.nodes.push({ ...original, element_id: `book-teammate-${index}`, label, status: "completed", related_refs: [{ kind: "conversation_turn", session_id: SESSION_ID, conversation_id: "conversation_agent", turn_id: `book-finished-${index}` }], target_ref: { kind: "teammate", session_id: SESSION_ID, teammate_id: `book-teammate-${index}` } });
   await route.fulfill({ response, json: body });
  });
  await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
  const notice = page.locator('[data-item-id="book-correction"]');
  await expect(notice).toBeVisible();
  await expect.soft(page.locator('[data-tool-invocation-id="book-stop-1"] .tool-line')).toContainText("python3 scripts/book-check.py", { timeout: testTime(500) });
  await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `book-${theme}-${width}-system-shell.png`) });
  expect.soft(await notice.innerText()).not.toMatch(/process_tool_invocation_private|call_private/);
  expect.soft(await notice.innerText()).toContain("The command has ended.");
  expect.soft(await page.locator('[data-tool-invocation-id="book-stop-0"] .tool-line').innerText()).toContain("bun run status");
  // Completed unread is deliberately a solid dot, never a running ring. Captain being idle does not mark it read.
  const checker = page.locator('[data-tree-kind="teammate"]', { hasText: "Checker" });
  await expect(checker.locator('.status-marker[data-status="completed"]')).toHaveAttribute("aria-label", "Finished · not viewed yet");
  await expect(checker.locator(".status-marker")).not.toHaveClass(/is-animated/);
  await checker.locator(".status-marker").hover();
  await expect(page.getByRole("tooltip")).toHaveText("Finished · not viewed yet");
  await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `book-${theme}-${width}-unread.png`) });
  await page.mouse.move(width - 10, 100);
  for (let index = 0; index < 9; index++) {
   await page.locator('[role="tab"]', { hasText: "Captain agent" }).click();
   await page.locator(`[data-tool-invocation-id="book-stop-${index}"]`).getByRole("button", { name: "Open detail", exact: true }).click();
  }
  const strip = page.getByRole("tablist"), active = page.getByRole("tab", { selected: true }).locator("..");
  await expect(page.getByRole("combobox", { name: "Switch tab" })).toBeVisible();
  await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `book-${theme}-${width}-tabs.png`) });
  await expect.configure({ soft: true }).poll(async () => { const a = await active.boundingBox(), b = await strip.boundingBox(); return !!a && !!b && a.x >= b.x + 10 && a.x + a.width <= b.x + b.width - 10; }, { timeout: testTime(500) }).toBe(true);
  const nav = page.getByRole("navigation", { name: "Session Tree" });
  await nav.evaluate(node => { node.scrollTop = node.scrollHeight; });
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  const bounds = await nav.boundingBox(), footer = await settings.boundingBox();
  expect.soft(bounds!.y + bounds!.height).toBeLessThanOrEqual(footer!.y);
  expect.soft(footer!.height).toBeGreaterThanOrEqual(44);
  const lastRow = await nav.locator(".tree-row").last().boundingBox();
  expect.soft(lastRow!.y + lastRow!.height).toBeLessThanOrEqual(footer!.y - 12);
  await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `book-${theme}-${width}-sidebar.png`) });
 });

 test(`book page current refusal and fitted End (${theme}, ${width})`, async ({ page }) => {
  resetInteractionFixtureState(); fixtureState.flowStatus = "succeeded";
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
  const blockers = [{ teammate_id: "teammate_developer", kind: "turn_running", object_id: "old-turn", state: "waiting_tool" }, { teammate_id: "teammate_developer", kind: "background_shell", object_id: "process_shell_ready", operation_id: "tool_invocation_shell" }];
  await page.route(`**/sessions/${SESSION_ID}`, async route => {
   const response = await route.fetch(), body = await response.json();
   body.active_flow_runs = []; body.active_flow_run_ids = [];
   for (const graph of body.graphs) graph.latest_failed_queued_run = { command_id: "book-old-refusal", failure_code: "flow_teammates_busy", message: "Old two-cause refusal", terminal_at: "2026-06-02T04:00:00Z", details: { blockers } };
   await route.fulfill({ response, json: body });
  });
  await page.route(`**/sessions/${SESSION_ID}/graph-versions/*/runs`, async route => {
   await route.fulfill({ json: { status: "failed", command_id: "book-new-refusal", command_type: "graph.run", error: { code: "flow_teammates_busy", message: "Only the background command remains", details: { blockers: blockers.slice(1) } } } });
  });
  // The fixture's same four real graph nodes in a tall layout expose the lower controls' occlusion.
  await page.route(new RegExp(`/sessions/${SESSION_ID}/(?:graph-versions|flow-runs)/[^/?]+$`), async route => {
   const response = await route.fetch(), body = await response.json();
   const end = body.graph?.nodes?.find((node: { graph_node_id: string }) => node.graph_node_id === "finish");
   if (end) { end.node_kind = "EndNode"; end.label = "End"; end.shape = "rounded"; end.badges = []; }
   if (body.graph?.layout?.nodes) body.graph.layout.nodes.forEach((node: { x: number; y: number; width: number; height: number }, index: number) => { node.x = index === 3 ? -400 : 100; node.y = index * 240; node.width = 270; node.height = 150; });
   await route.fulfill({ response, json: body });
  });
  await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
  await page.locator('[data-tree-kind="graph"]').first().click();
  await expect(page.getByTestId("graph-run-failure")).toContainText("A reply is waiting");
  await page.getByRole("button", { name: "Fit all", exact: true }).click();
  const last = page.locator('.react-flow__node[data-id="finish"]');
  await expect(last).toBeVisible();
  const toolbar = page.locator(".graphViewActions"), canvas = page.locator(".react-flow");
  // Observe the final fit, not a transient clear frame during the 250ms pan/zoom.
  await page.locator(".react-flow__viewport").evaluate(element => new Promise<void>(resolve => {
   let previous = "", stable = 0;
   const frame = () => {
    const transform = getComputedStyle(element).transform;
    stable = transform === previous ? stable + 1 : 0; previous = transform;
    if (stable >= 4) resolve(); else requestAnimationFrame(frame);
   };
   requestAnimationFrame(frame);
  }));
  await expect.configure({ soft: true }).poll(async () => { const node = await last.boundingBox(), tools = await toolbar.boundingBox(), area = await canvas.boundingBox(); return !!node && !!tools && !!area && node.y + node.height <= tools.y - 8 && node.y >= area.y; }, { timeout: testTime(500) }).toBe(true);
  await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `book-${theme}-${width}-fit.png`) });
  await page.locator(".graph-runtime-strip").getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByTestId("flow-run-blockers").first()).toContainText("A background command");
  await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `book-${theme}-${width}-refusal.png`) });
  expect.soft(await page.getByTestId("flow-run-blockers").count()).toBe(1);
  expect.soft(await page.getByTestId("graph-run-failure").count()).toBe(0);

 });
}

for (const theme of ["classic", "notebook"]) for (const width of [1440, 1200]) {
 test(`Run refusal Teammate names (${theme}, ${width})`, async ({ page }) => {
  resetInteractionFixtureState(); fixtureState.flowStatus = "succeeded";
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(theme => localStorage.setItem("nimblings:theme", theme), theme);
  const teammateId = "teammate_hidden";
  // The shared tree contains this Teammate, but its default detail fixture only serves developer.
  await page.route(`**/sessions/${SESSION_ID}/teammates/${teammateId}`, async route => {
   const response = await route.fetch({ url: route.request().url().replace(/teammate_hidden$/, "developer") });
   const body = await response.json();
   body.teammate.teammate_id = teammateId; body.teammate.name = "Hidden persona";
   await route.fulfill({ response, json: body });
  });
  const blockers = [
   { teammate_id: teammateId, kind: "turn_running", object_id: "name-turn", state: "waiting_tool" },
   { teammate_id: "teammate_missing_name", kind: "background_shell", object_id: "process_shell_ready", operation_id: "tool_invocation_shell" },
  ];
  await page.route(`**/sessions/${SESSION_ID}`, async route => {
   const response = await route.fetch(), body = await response.json();
   body.active_flow_runs = []; body.active_flow_run_ids = [];
   for (const graph of body.graphs) graph.latest_failed_queued_run = { command_id: "name-old-refusal", failure_code: "flow_teammates_busy", message: "Teammates are busy", terminal_at: "2026-06-02T04:00:00Z", details: { blockers } };
   await route.fulfill({ response, json: body });
  });
  await page.route(`**/sessions/${SESSION_ID}/graph-versions/*/runs`, async route => {
   await route.fulfill({ json: { status: "failed", command_id: "name-current-refusal", command_type: "graph.run", error: { code: "flow_teammates_busy", message: "Teammates are busy", details: { blockers } } } });
  });
  await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
  await page.locator('[data-tree-kind="graph"]').first().click();
  const panel = page.getByTestId("flow-run-blockers"), headings = panel.locator(".run-blockers-teammate > strong");
  await expect(panel).toBeVisible();
  const sidebarName = await page.locator('[data-tree-kind="teammate"]').first().innerText();
  await expect.configure({ soft: true })(headings).toHaveText([sidebarName.trim(), "A Teammate"], { timeout: testTime(500) });
  await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `refusal-name-${theme}-${width}-history.png`) });
  await page.locator(".graph-runtime-strip").getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByTestId("graph-run-failure")).toHaveCount(0);
  await expect.configure({ soft: true })(headings).toHaveText([sidebarName.trim(), "A Teammate"], { timeout: testTime(500) });
  await page.screenshot({ path: join(EVIDENCE_DIR, "screenshots", `refusal-name-${theme}-${width}-current.png`) });
  await panel.getByRole("button", { name: "Open conversation", exact: true }).click();
  await expect(page.getByRole("tab", { selected: true })).toHaveAttribute("id", /teammate_hidden/);
 });
}

test("keeps a newly opened Flow selected when Session reconciliation is already queued", async ({ page }) => {
	resetInteractionFixtureState();
	await page.goto(`${baseUrl}/src/test/support/fixtures/webUI/session-refresh-navigation.html?session=${SESSION_ID}`);
	await page.locator(".tree-title", { hasText: GRAPH_NAME }).click();
	await expect(page.getByTestId("graph-canvas")).toBeVisible();
	const flowTab = page.locator(`[id="nimblings-tab-${encodeURIComponent(`flow:${FLOW_RUN_ID}`)}"]`);
	await expect(flowTab).toHaveCount(0);
	await page.evaluate(selector => window.dispatchEvent(new CustomEvent("test:open-flow-on-session-refresh", { detail: selector })), `.tree-title[data-tree-item-id="${FLOW_ELEMENT_ID}"]`);
	fixtureState.sessionControlSequence += 1;
	publishTargetUpdated();
	await expect(page.locator("html")).toHaveAttribute("data-session-refresh-navigation", "clicked");
	await expect(flowTab).toHaveAttribute("aria-selected", "true");
	await expect(page.locator(".flow-run-state-page")).toBeVisible();
	await page.getByRole("button", { name: "Open in Graph", exact: true }).click();
	await expect(page.getByTestId("graph-canvas")).toBeVisible();
	await expect(flowTab).toHaveAttribute("aria-selected", "false");
	await flowTab.click();
	await flowTab.locator("..").getByRole("button", { name: /^Close / }).click();
	await expect(page.locator(".tab-kind-graph").getByRole("tab")).toHaveAttribute("aria-selected", "true");
});

for (const theme of ["classic", "notebook"]) for (const state of ["running", "ended", "unknown"] as const)
 test(`unified async Shell detail keeps ${state} controls and output (${theme})`, async ({ page }, info) => {
	resetInteractionFixtureState();
	await installCaptainConversationFixture(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	await page.clock.setFixedTime(new Date("2026-11-23T12:03:20.000Z"));
	const id = "async-shell-review";
	const detail = shellOperationDetail();
	detail.operation = { ...detail.operation, operation_id: id, operation_kind: "tool", tool_id: "tool:shell.exec", operation_status: "finished", outcome: "success" };
	if (detail.view.kind !== "shell" || !detail.view.process) throw Error("Shell fixture required");
	detail.view.process.runtime = { state: state === "ended" ? "exited" : state, runtime_owner: state === "unknown" ? "unknown" : state === "ended" ? "released" : "held", can_stop: state === "running", stops_with: "session", ...(state === "unknown" ? { can_confirm_ended: true, end_reason: "host_restart" as const } : state === "ended" ? { end_reason: "exited" as const } : {}) };
	detail.view.process.created_at = detail.view.process.started_at = "2026-11-23T12:00:00.000Z";
	detail.view.process.updated_at = "2026-11-23T12:03:20.000Z";
	detail.view.console_output = { text: "audit ready\n<raw> preserved", truncated: false, bytes: 27 };
	if (state === "ended") detail.view.process.terminal = { kind: "exit", exit_code: 0, timed_out: false };
	if (state !== "running") detail.view.process.terminal_at = "2026-11-23T12:03:20.000Z";
	detail.launched_by = { label: "Captain", target: { kind: "captain" } };
	await page.route(`**/sessions/${SESSION_ID}/operations/${id}`, route => route.fulfill({ json: detail }));
	await page.route("**/conversations/conversation_captain?*", async route => {
		const response = await route.fetch(); const body = await response.json() as ConversationPageDTO;
		const turn = body.recent_turns.find(turn => turn.input_item)!;
		turn.items = [{ ...turn.input_item!, item_id: id, item_ordinal: 2, item_kind: "tool_call", producer_turn_id: turn.turn_id, accepted_command_id: undefined, body: { kind: "none" },
			tool: { tool_invocation_id: id, tool_id: "tool:shell.exec", operation_status: "finished", outcome: "success", detail_availability: "available", operation_ref: { kind: "operation", session_id: SESSION_ID, operation_id: id }, operation: detail.operation } }];
		body.recent_turns = [turn];
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	const callRow = page.locator(`[data-tool-invocation-id="${id}"]`);
	if (state === "ended") {
		await callRow.getByRole("button", { name: /^Expand / }).click();
		await expect(callRow.locator(".detail-item").filter({ hasText: /^Exit\s*0$/ })).toHaveCount(1);
		const rowText = (await callRow.innerText()).replace(/\s+/g, " ");
		expect(rowText.match(/\b(?:Exit(?: code)?|Exited)\s*0\b/g)).toHaveLength(1);
	}
	await callRow.getByRole("button", { name: "Open detail", exact: true }).click();
	await expect(page.locator(".operation-detail-page")).toBeVisible();
	await page.screenshot({ path: info.outputPath(`10a-${state}-${theme}-1440.png`) });
	const panel = page.locator(".operation-detail-page");
	await expect(panel).toHaveAttribute("data-detail-reachable-from", "flowrun-or-conversation");
	await expect(panel.locator(".operation-detail-header h2")).toHaveText("Shell command");
	await expect(panel.locator(".shell-detail")).toHaveCount(1);
	if(state === "running") await expect(panel.getByTestId("process-facts")).toContainText("Running for 3m 20s");
	await expect(panel.getByText("Background", { exact: true })).toHaveCount(1);
	await expect(panel).toContainText("Launched by Captain");
	await expect(panel).toContainText("audit ready");
	await expect(panel.getByTestId("process-state")).toHaveText(state === "running" ? "Running" : state === "ended" ? "Exited 0" : "Outcome unknown after reopen");
	if(state === "ended") {expect((await panel.innerText()).match(/Exited 0/g)).toHaveLength(1);await expect(panel.locator(".operation-detail-header .tool-duration")).toHaveText("3m 20s");}
 if(state === "unknown") {await expect(panel.getByTestId("process-facts")).not.toContainText("Ended");expect((await panel.innerText()).match(/Outcome unknown/g)).toHaveLength(1);}
	await expect(panel.getByTestId("process-stop")).toHaveCount(state === "running" ? 1 : 0);
	await expect(panel.getByTestId("process-confirm-ended")).toHaveCount(state === "unknown" ? 1 : 0);
	await expect(panel.getByRole("button", { name: "Open launching call", exact: true })).toHaveCount(0);
 });

for (const theme of ["classic", "notebook"]) for (const mode of ["foreground", "background"] as const) for (const state of ["running", "completed", "interrupted"] as const)
 test(`unified ${mode} Agent detail keeps exact ${state} task (${theme})`, async ({ page }, info) => {
	resetInteractionFixtureState(); await installCaptainConversationFixture(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	await page.clock.setFixedTime(new Date("2026-11-23T12:03:20.000Z"));
	const id = "async-agent-review", child = "conversation_exact_review", childTurn = "turn_exact_review";
	const detail = shellOperationDetail();
	detail.operation = { ...detail.operation, operation_id: id, operation_kind: "tool", tool_id: "tool:agent.spawn", operation_status: "finished", outcome: "success", started_at:"2026-11-23T12:00:00.000Z", terminal_at:"2026-11-23T12:00:00.010Z" };
	const prompt = Array.from({ length: 40 }, (_, i) => `Review task instruction ${i + 1}`).join("\n");
	detail.view = Object.assign({ kind: "agent" as const, tool_invocation_id: id, tool_id: "tool:agent.spawn", operation_status: "finished", has_prompt: true, prompt_preview: { text: prompt, truncated: false, omitted_chars: 0, max_chars: 10000 }, spawn_state: "created" as const, child_conversation_id: child, child_turn_id: childTurn, child_turn_status: state }, { mode: "background", background: { agent_spawn_id: id, child_conversation_id: child, child_turn_id: childTurn, child_actor_id: "actor_exact_review", kind: "nimbling" as const, title: "Exact review task", task_text: "Review this exact async task", state, started_at:"2026-11-23T12:00:01.000Z", ended_at:state === "running" ? undefined : "2026-11-23T12:02:00.000Z", can_stop: state === "running", origin: { operation_id: id, conversation_id: "conversation_captain", turn_id: "turn_captain_e2e", turn_ordinal: 1 } } });
	if(mode === "foreground" && detail.view.kind === "agent") {
  detail.view.mode = "foreground"; delete detail.view.background;
  detail.operation.operation_status = state === "running" ? "running" : "finished";
  detail.operation.terminal_at = state === "running" ? undefined : "2026-11-23T12:02:00.000Z";
 }
 detail.launched_by = { label: "Captain", target: { kind: "captain" } };
	await page.route(`**/sessions/${SESSION_ID}/operations/${id}`, route => route.fulfill({ json: detail }));
	await page.route("**/conversations/conversation_agent?*", async route => {
		const response = await route.fetch(), body = await response.json() as ConversationPageDTO;
		const turn = body.recent_turns.find(turn => turn.input_item)!;
		turn.items = [{ ...turn.input_item!, item_id: id, item_ordinal: 2, item_kind: "tool_call", producer_turn_id: turn.turn_id, accepted_command_id: undefined, body: { kind: "none" }, tool: { tool_invocation_id: id, tool_id: "tool:agent.spawn", operation_status: "finished", outcome: "success", detail_availability: "available", operation_ref: { kind: "operation", session_id: SESSION_ID, operation_id: id }, operation: detail.operation } }];
		body.recent_turns = [turn]; await route.fulfill({ response, json: body });
	});
	const childReads: string[] = [];
	await page.route("**/conversations/conversation_exact_review?*", async route => {
		childReads.push(route.request().url());
		const response = await route.fetch({ url: route.request().url().replace(child, "conversation_agent") }), body = JSON.parse((await response.text()).replaceAll("conversation_agent", child)) as ConversationPageDTO;
		const turn = body.recent_turns[0]!; turn.turn_id = childTurn; turn.status = state;
		turn.delegation = { parent_turn_id: 'turn_captain_e2e', parent_conversation_id: 'conversation_captain', parent_actor_kind: 'captain', parent_label: 'Captain agent', spawn_operation_id: id, mode, result_returned_at: state === 'completed' ? '2026-11-23T12:02:00.000Z' : undefined } as NonNullable<typeof turn.delegation>;
		turn.node_run_id = 'inherited_parent_node'; turn.node_ref = { flow_run_id: FLOW_RUN_ID, graph_node_id: 'parent_node', node_label: 'Caller AINode' };
		if (turn.input_item) turn.input_item.body = { kind: "text", text: "Exact task transcript: review findings preserved", truncated: false, omitted_chars: 0, max_chars: 10000 };
		turn.items = []; body.recent_turns = [turn]; body.pending_input_requests = []; body.queued_inputs = [];
		await route.fulfill({ response, json: body });
	});
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await openAINodeHarness(page);
	const row = page.locator(`[data-tool-invocation-id="${id}"]`);
	await row.getByRole("button", { name: /^Expand / }).click();
	await row.getByRole("button", { name: "Open full prompt", exact: true }).click();
	const panel = page.locator(".operation-detail-page"); await expect(panel).toBeVisible();
	await page.screenshot({ path: info.outputPath(`r2-2-${mode}-${state}-${theme}-1440.png`) });
	await expect(panel.locator('.conversation-delegation-label')).toContainText(`Task from Captain · ${mode}`);
	await expect(panel.locator('.conversation-segment-label, .conversation-delegation-footer, [data-testid="operation-execution-line"] .operation-launcher-link')).toHaveCount(0);
	await expect(panel).not.toContainText('Result returned');
	const header=panel.locator(".operation-detail-header");
 const lifecycle=panel.getByTestId("operation-execution-line");
 if(state === "running" && mode === "background") {
  await expect(lifecycle).toContainText(/Call returned \d{2}:\d{2}:\d{2} · agent still working/);
  await expect(lifecycle).not.toContainText("Ended");
  await expect(lifecycle.locator('time[datetime="2026-11-23T12:00:00.010Z"]')).toHaveCount(1);
  await expect(header.locator(".tool-duration")).toHaveText("call 10ms");
 } else if (state !== "running") {
  await expect(lifecycle).toContainText("Ended");
  await expect(lifecycle.locator('time[datetime="2026-11-23T12:02:00.000Z"]')).toHaveCount(1);
  await expect(lifecycle).not.toContainText("agent still working");
  await expect(header.locator(".tool-duration")).not.toContainText("call ");
 }
 await expect(header.getByTestId("agent-detail-state")).toHaveCount(1);
 await expect(panel.getByTestId("agent-detail-state")).toHaveCount(1);
 await expect(header.getByTestId("agent-detail-stop")).toHaveCount(mode === "background" && state === "running" ? 1 : 0);
 if(state === "running" && mode === "background") {
  const badge=(await header.getByTestId("agent-detail-state").boundingBox())!, stop=(await header.getByTestId("agent-detail-stop").boundingBox())!;
  expect(Math.abs(badge.y+badge.height/2-stop.y-stop.height/2)).toBeLessThanOrEqual(2);
  expect(stop.x).toBeGreaterThanOrEqual(badge.x+badge.width);
 }
 await expect(panel.getByText("Background", { exact: true })).toHaveCount(mode === "background" ? 1 : 0);
 await expect(panel.getByRole("region", {name:"Task execution",exact:true})).toBeVisible();
 await expect(panel.getByRole("region", {name:"Task status",exact:true})).toHaveCount(0);
	await expect(panel.getByTestId("agent-detail-stop")).toHaveCount(mode === "background" && state === "running" ? 1 : 0);
	await expect(panel).toContainText("Exact task transcript: review findings preserved");
 await expect(panel.locator(".conversation-turn-ended")).toHaveCount(0);
 if(state === "completed") expect((await panel.innerText()).match(/\bcompleted\b/gi)).toHaveLength(1);
	expect(childReads.length).toBeGreaterThan(0);
	for (const url of childReads) expect(new URL(url).searchParams.get("turn_id")).toBe(childTurn);
 });

for (const theme of ["classic", "notebook"]) for (const state of ["running", "ended", "unknown"] as const)
 test(`async Shell entries converge for ${state} controls and output (${theme})`, async ({ page }, info) => {
	resetInteractionFixtureState();
	await installCaptainConversationFixture(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.addInitScript(value => localStorage.setItem("nimblings:theme", value), theme);
	const id = "async-shell-review";
	const detail = shellOperationDetail();
	detail.operation = { ...detail.operation, operation_id: id, operation_kind: "tool", tool_id: "tool:shell.exec", operation_status: "finished", outcome: "success" };
	if (detail.view.kind !== "shell" || !detail.view.process) throw Error("Shell fixture required");
	detail.view.process.runtime = { state: state === "ended" ? "exited" : state, runtime_owner: state === "unknown" ? "unknown" : state === "ended" ? "released" : "held", can_stop: state === "running", stops_with: "session", ...(state === "unknown" ? { can_confirm_ended: true, end_reason: "host_restart" as const } : state === "ended" ? { end_reason: "exited" as const } : {}) };
	detail.view.console_output = { text: "audit ready\n<raw> preserved", truncated: false, bytes: 27 };
	if (state === "ended") detail.view.process.terminal = { kind: "exit", exit_code: 0, timed_out: false };
	if (state !== "running") detail.view.process.terminal_at = "2026-11-22T12:10:00Z";
	detail.launched_by = { label: "Captain", target: { kind: "captain" } };
	await page.route(`**/sessions/${SESSION_ID}/operations/${id}`, route => route.fulfill({ json: detail }));
	await page.route("**/conversations/conversation_captain?*", async route => {
		const response = await route.fetch(); const body = await response.json() as ConversationPageDTO;
		const turn = body.recent_turns.find(turn => turn.input_item)!;
		turn.items = [{ ...turn.input_item!, item_id: id, item_ordinal: 2, item_kind: "tool_call", producer_turn_id: turn.turn_id, accepted_command_id: undefined, body: { kind: "none" },
			tool: { tool_invocation_id: id, tool_id: "tool:shell.exec", operation_status: "finished", outcome: "success", detail_availability: "available", operation_ref: { kind: "operation", session_id: SESSION_ID, operation_id: id }, operation: detail.operation } }];
		body.recent_turns = [turn];
		await route.fulfill({ response, json: body });
	});
	await page.route(`**/sessions/${SESSION_ID}/processes*`, async route => {
		const response = await route.fetch(), body = await response.json();
		body.processes = [{ process_ref: "process_exact", operation_id: id, command: "bun run status", state: state === "ended" ? "exited" : state, runtime_owner: state === "unknown" ? "unknown" : state === "ended" ? "released" : "held", can_stop: state === "running", stops_with: "session", ...(state === "ended" ? { exit_code: 0, end_reason: "exited" } : state === "unknown" ? { end_reason: "host_restart", can_confirm_ended: true } : {}), origin: { operation_id: id, conversation_id: "conversation_captain" }, owner: { kind: "captain", label: "Captain" } }]; body.agents = []; body.ended_total = state === "ended" ? 1 : 0; body.running_count = state === "ended" ? 0 : 1;
		await route.fulfill({ response, json: body });
	});
	await page.addInitScript(sessionId => sessionStorage.setItem(`nimblings.process-tabs.v1:${sessionId}`, JSON.stringify({version:1, session_id: sessionId, tabs:[{operation_id:"legacy_process",title:"Old process"}]})), SESSION_ID);
	await page.goto(`${baseUrl}/ui?session=${SESSION_ID}`);
	await page.locator(`[data-tool-invocation-id="${id}"]`).getByRole("button", { name: "Open detail", exact: true }).click();
	await expect(page.locator(".operation-detail-page")).toBeVisible();
	if (state === "ended") await page.locator('[data-tree-item-id="processes:ended"]').click();
	await page.locator(`[data-background-id="process:${id}"] .background-work-title`).click();
	await page.screenshot({ path: info.outputPath(`2c-${state}-${theme}-1440.png`) });
	await expect(page.locator(".tab-kind-process")).toHaveCount(0);
	await expect(page.getByRole("tab", { selected: true })).toHaveAttribute("id", /operation%3Aasync-shell-review/);
	await expect(page.locator(".tab-kind-operation")).toHaveCount(1);
	const panel = page.locator(".operation-detail-page");
	await expect(panel.getByText("Background", { exact: true })).toHaveCount(1);
	await expect(panel).toContainText("Launched by Captain");
	await expect(panel).toContainText("audit ready");
	await expect(panel.getByTestId("process-state")).toHaveText(state === "running" ? "Running" : state === "ended" ? "Exited 0" : "Outcome unknown after reopen");
	await expect(panel.getByTestId("process-stop")).toHaveCount(state === "running" ? 1 : 0);
	await expect(panel.getByTestId("process-confirm-ended")).toHaveCount(state === "unknown" ? 1 : 0);
	await expect(panel.getByRole("button", { name: "Open launching call", exact: true })).toHaveCount(0);
 });
