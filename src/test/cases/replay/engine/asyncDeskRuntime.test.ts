import { ScenarioBrowserChecks } from "../../../tooling/replay/commands/scenarioBrowserChecks";
import { ReplayWatchController } from "../../../tooling/replay/commands/replayWatch";
import { evaluateAsyncDesk, readAsyncDeskFacts } from "../../../tooling/replay/commands/scenarioAsyncDeskChecks";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ShellProcessSupervisor } from "../../../../tools/shell/processSupervisor";
import { attemptFixture } from "../../../support/replay/engine/runtimeHarness.support";
import { baseScenario, captainMessage, captainPromptAction, sessionCreateAction } from "../../../support/replay/engine/scenarioInputHarness.support";
import { executeReplayAttempt } from "../../../tooling/replay/engine/runtime";
import { parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { readAuthoringModelRequest } from "../../../tooling/replay/engine/authoringModelRequest";
import { claimReplayResourceRuntimeQuiescenceAttestation } from "../../../tooling/replay/engine/replayResourceRuntimeBinding";
import { testTime } from "../../../support/common/testTime";

const source = (channelId: string, turnOrdinal: number, callOrdinal: number, toolCallId: string) => ({ channel_id: channelId, turn_ordinal: turnOrdinal, call_ordinal: callOrdinal, tool_call_id: toolCallId });
const tool = (toolCallId: string, toolId: string, argumentsJson: object) => ({ tool_call_id: toolCallId, tool_id: toolId, arguments_json: argumentsJson });
const response = (channelId: string, turnOrdinal: number, callOrdinal: number, toolCalls: object[] = []) => ({ entry_id: `reply-${channelId}-${turnOrdinal}-${callOrdinal}`, channel_id: channelId, turn_ordinal: turnOrdinal, call_ordinal: callOrdinal, kind: "model_response", role: "assistant", content: toolCalls.length ? null : "Finished this request.", tool_calls: toolCalls });
const message = (entryId: string, turnOrdinal: number, content: string, guide = false) => ({ entry_id: entryId, channel_id: "editor", turn_ordinal: turnOrdinal, kind: "message", role: "user", content, ...(guide ? { message_mode: "guide" } : {}) });
const conversation = (turnOrdinal?: number) => ({ ref: turnOrdinal ? { type: "turn", scope: "for_channel", channel_id: "editor", turn_ordinal: turnOrdinal } : { type: "conversation", scope: "for_channel", channel_id: "editor" } });
function action(actionId: string, kind: string, target: object, waitFor: object, messageEntryId?: string, mode?: string) {
	return { action_id: actionId, kind, target, payload: mode ? { mode } : {}, wait_for: waitFor, timeout_ms: testTime(45000), ...(messageEntryId ? { message_entry_id: messageEntryId } : {}) };
}
function scenario(omitNotice = false, browser = false) {
	const definition = baseScenario({ input_state: omitNotice ? "authoring" : "strict_ready",
		workspace: { seed_files: [{ relative_path: "data/books.csv", content: "title\nOne\nTwo\nThree\nFour\nFive\nSix\n" }] },
		actors: [{ actor_key: "captain", expected_kind: "captain" }, { actor_key: "editor", expected_kind: "teammate", teammate_id: "editor" }],
		channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }, { channel_id: "editor", kind: "teammate_direct", actor_key: "editor", expected_actor_kind: "teammate", expected_teammate_id: "editor", created_by: source("captain", 1, 3, "create-editor") }],
		actions: [sessionCreateAction(), { ...captainPromptAction(), timeout_ms: testTime(45000), wait_for: { kind: "notice.turn.completed", source: source("captain", 1, 1, "background") } },
			action("reminder-notice", "ui.wait_for", { ref: { type: "session", scope: "current" } }, { kind: "notice.turn.completed", source: source("captain", 1, 2, "reminder") }),
			action("ask-editor", "conversation.message.submit", conversation(), { kind: "tool.status", source: source("editor", 1, 1, "read-books"), status: "running" }, "ask-editor", "queue"),
			action("guide-editor", "conversation.message.submit", conversation(1), { kind: "conversation.turn.status", channel_id: "editor", turn_ordinal: 1, status: "completed" }, "guide-editor", "guide"),
			action("check-editor", "conversation.message.submit", conversation(), { kind: "tool.status", source: source("editor", 2, 1, "slow-check"), status: "running" }, "check-editor", "queue"),
			action("interrupt-editor", "conversation.interrupt", conversation(2), { kind: "conversation.turn.status", channel_id: "editor", turn_ordinal: 2, status: "interrupted" }),
			action("finish-editor", "conversation.message.submit", conversation(), { kind: "conversation.turn.status", channel_id: "editor", turn_ordinal: 3, status: "completed" }, "finish-editor", "queue"),
		], acceptance: { required_story: ["async_controls"] },
	});
	const entries = [captainMessage(),
		response("captain", 1, 1, [tool("background", "tool:shell.exec", { command: "sleep 2; printf INDEX > index.txt", mode: "background" })]),
		response("captain", 1, 2, [tool("reminder", "tool:captain.reminder_set", { delay_seconds: 10, note: "Read the task list." })]),
		response("captain", 1, 3, [tool("create-editor", "tool:teammate.create", { id: "editor", name: "Editor", description: "Summarize books", prompt: "Follow the user's Guide and summarize the books." })]), response("captain", 1, 4),
		...(!omitNotice ? [response("captain", 2, 1), response("captain", 3, 1)] : []),
		message("ask-editor", 1, "Read data/books.csv, then write summary.md."), message("guide-editor", 1, "Only the first five books.", true),
		...(!omitNotice ? [response("editor", 1, 1, [tool("read-books", "tool:shell.exec", { command: browser ? "sleep 5; cat data/books.csv" : "sleep 0.5; cat data/books.csv" })]), response("editor", 1, 2, [tool("summary", "tool:file.write", { path: "summary.md", content: "One\nTwo\nThree\nFour\nFive\n" })]), response("editor", 1, 3)] : []),
		message("check-editor", 2, "Run the slow check."), ...(!omitNotice ? [response("editor", 2, 1, [tool("slow-check", "tool:shell.exec", { command: "sleep 30" })])] : []),
		message("finish-editor", 3, "Finish with a quick check instead."), ...(!omitNotice ? [response("editor", 3, 1, [tool("finish-check", "tool:shell.exec", { command: "test -f summary.md; printf CHECKED" })]), response("editor", 3, 2)] : []),
	];
	return parseScenarioInputDocuments(JSON.stringify(definition), entries.map(entry => JSON.stringify(entry)).join("\n"));
}

describe("graph-free async strict runtime", () => {
	it.each([false, true])("closes authoring with a running background command (stop fails: %s)", async stopFails => {
		const definition = baseScenario({ input_state: "authoring" });
		const background = tool("background", "tool:shell.exec", { command: "sh -c 'sleep 15'", mode: "background" });
		const captured = { ...background, provider_metadata: { provider_call_id: "background" } };
		const entries = [captainMessage(), { ...response("captain", 1, 1, [background]), content: "", captured_response: {
			status: "completed", assistant_text: "", stop_reason: "tool_calls", tool_calls: [captured],
			output_parts: [{ kind: "assistant_text", text: "Starting the background command.", message_phase: "commentary" }, { kind: "tool_call", tool_call: captured }],
		} }];
		const input = parseScenarioInputDocuments(JSON.stringify(definition), entries.map(entry => JSON.stringify(entry)).join("\n"));
		const fixture = await attemptFixture(`async-author-live-close-${stopFails}`, input.scenario.scenario_id);
		const privatePath = join(fixture.artifacts, "authoring-model-request.json");
		mkdirSync(fixture.artifacts, { recursive: true });
		writeFileSync(privatePath, "stale previous request");
		let owner: ShellProcessSupervisor | undefined;
		let childPid: number | undefined;
		let checked = false;
		const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
		const start = ShellProcessSupervisor.prototype.startAsync;
		const startSpy = vi.spyOn(ShellProcessSupervisor.prototype, "startAsync").mockImplementation(function (this: ShellProcessSupervisor, ...args) {
			owner = this;
			return start.apply(this, args);
		});
		const stopSpy = stopFails ? vi.spyOn(ShellProcessSupervisor.prototype, "stop").mockImplementation(async (processRef, signal = "SIGTERM") => ({
			process_ref: processRef, found: true, status: "kill_failed", stop_signal: signal, escalated: true, exit_code: null, signal: null,
			stdout: { text: "", bytes: 0, truncated: false }, stderr: { text: "", bytes: 0, truncated: false }, duration_ms: 0,
		})) : undefined;
		try {
			const attempt = executeReplayAttempt({ mode: "authoring", run_id: fixture.runId, scenario_input: input, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
				test_hooks: { before_product_close() {
					childPid = fixture.scope.snapshot().ledger.observed.processes.find(process => process.role === "captain")?.pid;
					expect(childPid).toBeTypeOf("number");
					expect(alive(childPid!)).toBe(true);
					expect(owner?.listHeldProcessRefs()).toHaveLength(1);
					// Replay has both its empty bootstrap Session and the Session created by the story.
					expect(readdirSync(join(fixture.scope.ownedPaths.session, "sessions")).filter(name => name.endsWith(".sqlite"))).toHaveLength(2);
				} },
			});
			if (stopFails) {
				await expect(attempt).rejects.toThrow("One or more AppServer resources failed to close");
				expect(existsSync(privatePath)).toBe(false);
				expect(owner?.listHeldProcessRefs()).toHaveLength(1);
				expect(alive(childPid!)).toBe(true);
			} else {
				await expect(attempt).resolves.toMatchObject({ status: "authoring_waiting_response", waiting: { coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 2 } } });
				const raw = JSON.parse(readFileSync(privatePath, "utf8"));
				const publicHandoff = JSON.parse(readFileSync(join(fixture.artifacts, "authoring-waiting-response.json"), "utf8"));
				expect(readAuthoringModelRequest(fixture.artifacts, publicHandoff)).toEqual(raw);
				expect(JSON.stringify(raw)).toContain('"provider_call_id":"background"');
				expect(Object.keys(raw).some(key => /auth|header|credential|api_key|secret/i.test(key))).toBe(false);
				expect(JSON.stringify(raw)).not.toMatch(/"(?:authorization|api_key|access_token|credentials|headers)"\s*:/i);
				expect(JSON.parse(readFileSync(`${privatePath}.binding.json`, "utf8"))).toMatchObject({ coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 2 } });
				expect(owner?.listHeldProcessRefs()).toEqual([]);
				expect(alive(childPid!)).toBe(false);
				expect(alive(-childPid!)).toBe(false);
			}
			checked = true;
		} finally {
			startSpy.mockRestore();
			stopSpy?.mockRestore();
			for (const ref of owner?.listHeldProcessRefs() ?? []) await owner!.stop(ref, "SIGKILL");
			await fixture.binding.stop_observation();
			const cleanup = await fixture.scope.finalize(stopFails ? "failed" : "succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
			if (!stopFails && checked) expect(cleanup).toMatchObject({ status: "completed", cleanup: { status: "completed", errors: [] }, ledger: { verified: { process_scope_empty: true, ports: [{ released: true }] } } });
			if (stopFails) expect(cleanup.cleanup.errors).toContainEqual({ component: "runtime", path_kind: null, code: "runtime_not_quiescent" });
		}
	}, testTime(45000));

	it.each(["authoring", "strict", "browser"] as const)("combines native notifications, Guide and Interrupt/new user Turn (%s)", async mode => {
		const input = scenario(mode === "authoring", mode === "browser");
		const fixture = await attemptFixture(`async-desk-${mode}`, input.scenario.scenario_id);
		console.info("async desk owned runtime", JSON.stringify({ root: fixture.root, pid: process.pid, port: fixture.port }));
		const controller = mode === "browser" ? new ReplayWatchController("fast", process.cwd(), { viewport: { width: 1200, height: 800 }, headless: true, cacheDir: join(fixture.artifacts, "vite-cache") }) : undefined;
		let observed = false;
		let nativeFacts: unknown;
		let independentFailures: string[] | undefined;
		try {
			const result = await executeReplayAttempt({ mode: mode === "browser" ? "strict" : mode, run_id: fixture.runId, scenario_input: input, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
				test_hooks: {
					...(controller ? {
						execute_action_command: async command => { try { return await controller.executeActionCommand(command); } catch (error) { console.error("visible async action failed", command.action.action_id, String(error)); throw error; } },
						on_action_commanded: (action, state) => controller.onActionCommanded(action, state),
						before_replay_response_delivery: call => controller.beforeReplayResponseDelivery(call),
						before_action_boundary: (action, state) => controller.beforeAction(action, state, fixture.port, input),
						after_action_boundary: action => controller.afterAction(action),
					} : {}),
					on_action_executed(actionId) { console.info("async desk action completed", actionId); }, async before_product_close() {
					if (controller?.currentPage) await new ScenarioBrowserChecks(join(fixture.artifacts, "process-capture"), "example-4-async-desk").captureAsyncDeskProcesses(controller.currentPage);
					const sessions = join(fixture.scope.ownedPaths.session, "sessions");
					const id = readdirSync(sessions).find(name => name.startsWith("session_") && name.endsWith(".sqlite"))!;
					const db = new Database(join(sessions, id), { readonly: true });
					try {
						if (mode !== "authoring") {
							independentFailures = evaluateAsyncDesk(readAsyncDeskFacts({ sqlite: db }, fixture.scope.ownedPaths.workspace, input.scenario.workspace));
							const turns = db.query("SELECT status FROM turns WHERE actor_id IN (SELECT actor_id FROM actors WHERE teammate_id='editor') ORDER BY turn_ordinal").all();
							nativeFacts = { turns, notices: db.query("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries").get(), guides: db.query("SELECT COUNT(*) AS n FROM events WHERE event_type='steer.applied'").get() };
						}
						observed = true;
					} finally { db.close(); }
				} },
			});
			if (result.status === "failed") console.info("async desk failure", JSON.stringify({ ...result, causal_report: { ...result.causal_report, links: result.causal_report?.links.filter(link => link.status === "failed") } }));
			expect(observed).toBe(true);
			expect(result).toMatchObject(mode !== "authoring" ? { status: "completed" } : { status: "authoring_waiting_response", waiting: { channel_kind: "captain", coordinate: { channel_id: "captain", turn_ordinal: 2, call_ordinal: 1 } } });
			if (mode !== "authoring") {
				expect(independentFailures?.filter(key => ["notices", "guide", "interrupt"].includes(key))).toEqual([]);
				expect(nativeFacts).toEqual({ turns: [{ status: "completed" }, { status: "interrupted" }, { status: "completed" }], notices: { n: 2 }, guides: { n: 1 } });
				expect(readFileSync(join(fixture.scope.ownedPaths.workspace, "summary.md"), "utf8")).toBe("One\nTwo\nThree\nFour\nFive\n");
			}
		} finally {
			await controller?.close();
			await fixture.binding.stop_observation();
			const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
			expect(cleanup).toMatchObject({ status: "completed", cleanup: { status: "completed", errors: [] } });
		}
	}, testTime(120000));
});

describe("native notification delivery modes", () => {
	it.each(["merged", "reopened"] as const)("observes %s notices without inventing or duplicating a Turn", async mode => {
		const coordinate = source("captain", 1, 1, "background");
		const noticeWait = { kind: mode === "merged" ? "notice.delivered" : "notice.turn.completed", source: coordinate };
		const definition = baseScenario({ input_state: "strict_ready", actions: [sessionCreateAction(), { ...captainPromptAction(), wait_for: noticeWait, timeout_ms: testTime(30000) },
			action("confirm-delivery", "ui.wait_for", { ref: { type: "session", scope: "current" } }, mode === "merged" ? { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 1, status: "completed" } : noticeWait)],
			lifecycle_controls: mode === "reopened" ? [{ control_id: "reopen-after-delivery", kind: "server.restart", after_action_id: "captain-turn-01", timeout_ms: testTime(30000), wait_for: { kind: "business_ref.available", reference: { type: "session", scope: "current" } } }] : [],
		});
		const replies = mode === "merged" ? [response("captain", 1, 2, [tool("hold", "tool:shell.exec", { command: "sleep 1" })]), response("captain", 1, 3)] : [response("captain", 1, 2), response("captain", 2, 1)];
		const input = parseScenarioInputDocuments(JSON.stringify(definition), [captainMessage(), response("captain", 1, 1, [tool("background", "tool:shell.exec", { command: mode === "merged" ? "sleep 0.2" : "sleep 2", mode: "background" })]), ...replies].map(e => JSON.stringify(e)).join("\n"));
		const fixture = await attemptFixture(`async-notice-${mode}`, input.scenario.scenario_id);
		let facts: unknown;
		try {
			const result = await executeReplayAttempt({ mode: "strict", run_id: fixture.runId, scenario_input: input, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
				test_hooks: { before_product_close() {
					const directory = join(fixture.scope.ownedPaths.session, "sessions");
					const id = readdirSync(directory).find(name => name.startsWith("session_") && name.endsWith(".sqlite"))!;
					const db = new Database(join(directory, id), { readonly: true });
					try { facts = { notices: db.query("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries").get(), turns: db.query("SELECT COUNT(*) AS n FROM turns").get(), epochs: db.query("SELECT COUNT(*) AS n FROM session_runtime_epochs").get() }; }
					finally { db.close(); }
				} },
			});
			expect(result).toMatchObject({ status: "completed" });
			expect(facts).toEqual({ notices: { n: 1 }, turns: { n: mode === "merged" ? 1 : 2 }, epochs: { n: mode === "merged" ? 1 : 2 } });
		} finally {
			await fixture.binding.stop_observation();
			const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
			expect(cleanup).toMatchObject({ status: "completed", cleanup: { status: "completed", errors: [] } });
		}
	}, testTime(60000));
});
