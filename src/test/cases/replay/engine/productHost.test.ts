import { graphRepairBindingFixture } from "../../../support/replay/engine/graphRepairBinding.support";
import { admitRuntimeReferences } from "../../../tooling/replay/engine/runtimeReferenceManifest";
import { captureRuntimeReferenceSources, materializeRuntimeReferences } from "../../../tooling/replay/engine/runtimeReferenceMap";
import { exportGraphSource } from "../../../../graph/source/export";
import { Database } from "bun:sqlite";
import { createGraphFixtureBuilder } from "../../../support/builders/graph/builder";
import { baseScenario, captainMessage, captainPromptAction, sessionCreateAction } from "../../../support/replay/engine/scenarioInputHarness.support";
import { readAsyncObservation } from "../../../tooling/replay/engine/asyncObserver";
import { resolveScenarioGraphBinding, resolveScenarioChannelOwner, resolveScenarioToolInvocation, resolveModelCallChannel } from "../../../tooling/replay/engine/modelCallChannelResolver";
import { readAutomaticCaptainTurnProof, readReopenReportTurnProof, automaticCaptainTurnSource } from "../../../tooling/replay/engine/runtimeNoticeAuthority";
import type { AdapterStreamInput, ModelRequest, ModelResponse, ModelToolCall } from "../../../../model";
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { attemptFixture, strictCaptainScenario, scenarioInput, graphActionScenario } from "../../../support/replay/engine/runtimeHarness.support";
import { waitForCondition, nodeCommand } from "../../../support/harnesses/toolsHarness";
import { testTime } from "../../../support/common/testTime";
import { startProductHost, productHostIdentity, hardKillProductHost, type ProductHost } from "../../../tooling/replay/engine/productHost";
import { executeReplayAttempt, executeScenarioActions, resolveAsyncCaptainGraphPreview } from "../../../tooling/replay/engine/runtime";
import { attestReplayResourceRuntimeQuiescence, claimReplayResourceRuntimeQuiescenceAttestation } from "../../../tooling/replay/engine/replayResourceRuntimeBinding";
import { withTriggerSourceCompatibility, triggerSourceInputDigest, triggerCaptainTurnCoordinate, validateTriggerSourcePolicy } from "../../../tooling/replay/engine/triggerSourceCompat";
import { executeExtendedAction } from "../../../tooling/replay/engine/extendedActions";
import { signalReplayOwnedProcess } from "../../../tooling/replay/engine/replayResourceRuntimeBinding";
import { parseWebUIActions } from "../../../tooling/replay/webuiActionSchema";
import { loadScenarioInput, parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import type { ModelProviderAdapter } from "../../../../model";
import { deliverCaptainRuntimeNotices } from "../../../../execution";
import { terminalizeTurn } from "../../../../storage";
import { createCaptainMessageQueue } from "../../../../server/captain/captainMessageQueue";
import { openIdleWorld, CAPTAIN_HANDLE, addTurn, startAsyncShell, endShell, finishTurn } from "../../../support/fixtures/storage/teammateIdleFixture";

describe("isolated Replay product host", () => {
	it("does not authenticate native notice redelivery Turns as report Turns", async () => {
		const world = await openIdleWorld("2030-01-01T00:00:00.000Z");
		const origin = addTurn(world, CAPTAIN_HANDLE, "report-proof-origin");
		const shell = startAsyncShell(world, origin, "report-proof-shell");
		endShell(world, shell.processRef);
		finishTurn(world, origin, CAPTAIN_HANDLE.conversationId);
		const queue = createCaptainMessageQueue({ db: world.db, projectRoot: world.db.session.project_root, now: world.tick });
		for (let delivery = 0; delivery < 2; delivery++) {
			expect(deliverCaptainRuntimeNotices(world.db, world.tick()), `delivery ${delivery + 1}`).toEqual([CAPTAIN_HANDLE.conversationId]);
			const drained = await queue.drainOwned(CAPTAIN_HANDLE.conversationId, async work => {
				expect(await queue.start(work.input, work.persisted)).toBe(true);
				if (delivery > 0) expect(work.input.clientCommandId).toMatch(/^captain_runtime_notice_batch_redelivery_/u);
				const turnId = work.coordinate.turnId;
				expect(readReopenReportTurnProof(world.db, turnId)).toBeUndefined();
				expect(automaticCaptainTurnSource(readAutomaticCaptainTurnProof(world.db, turnId), turnId)).toMatchObject({ kind: "runtime_notices" });
				terminalizeTurn(world.db, { turn_id: turnId, status: "failed", terminal_at: world.tick() });
			});
			expect(drained.blocked).toBeUndefined();
			expect(drained.outcomes).toHaveLength(1);
		}
	});

	it("keeps the response ledger outside a real SIGKILL and consumes each reply once after same-database reopening", async () => {
		const source = strictCaptainScenario();
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...source.scenario, lifecycle_controls: [{
			control_id: "hard-reopen", kind: "server.sigkill", after_action_id: source.scenario.actions[1]!.action_id,
			wait_for: { kind: "business_ref.available", reference: { type: "session", scope: "current" } }, timeout_ms: testTime(5000),
		}] }), source.conversation.flatMap<unknown>(entry => entry.kind === "model_response" ? [entry, {
			kind: "model_response", role: "assistant", entry_id: `${entry.entry_id}-done`, channel_id: entry.channel_id,
			turn_ordinal: entry.turn_ordinal, call_ordinal: 2, content: "The Graph is ready.", tool_calls: [],
		}] : [entry]).map(entry => JSON.stringify(entry)).join("\n"));
		const fixture = await attemptFixture("isolated-reply-ledger", scenario.scenario.scenario_id);
		const identities: { pid: number; runner_pid: number }[] = [];
		try {
			const result = await executeReplayAttempt({ mode: "strict", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
				test_hooks: { on_product_process: identity => identities.push(identity) },
			});
			expect(result, JSON.stringify(result)).toMatchObject({ status: "completed" });
			expect(identities).toHaveLength(2);
			expect(new Set(identities.map(identity => identity.pid)).size).toBe(2);
			expect(identities.every(identity => identity.runner_pid === process.pid && identity.pid !== process.pid)).toBe(true);
			const consumption = JSON.parse(readFileSync(join(fixture.artifacts, "recording-consumption.json"), "utf8"));
			expect(consumption.counts).toEqual({ available: 0, claimed: 0, completed: 4, failed: 0, cancelled: 0, interrupted: 0 });
			expect(new Set(consumption.responses.map((row: { entry_id: string }) => row.entry_id)).size).toBe(4);
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, testTime(30000));

	it.each(["native report", "browser report", "plain text"] as const)("authenticates the actual Captain request from a loss-report action (%s)", async contentKind => {
		const reply = (n: number, toolCalls: ModelToolCall[]) => ({ kind: "model_response", role: "assistant", entry_id: `shell-response-${n}`, channel_id: "captain", turn_ordinal: 1, call_ordinal: n, content: toolCalls.length ? null : "The command is running.", tool_calls: toolCalls });
		const original = scenarioInput("strict_ready", [reply(1, [{ tool_call_id: "server", tool_id: "tool:shell.exec", arguments_json: { command: nodeCommand("setInterval(() => {}, 1000)"), mode: "background" } }]), reply(2, [])], { captainWait: { kind: "command.result", status: "completed" }, acceptance: { required_causal_links: ["response_to_model_call"] } });
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, input_state: "authoring", actions: [...original.scenario.actions, { action_id: "send-report", kind: "reopen_report.send_to_captain", target: { ref: { type: "turn", scope: "for_channel", channel_id: "captain", turn_ordinal: 1 } }, payload: { note: "Inspect only, then ask before stopping the surviving command.", analysis_only: true }, wait_for: { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 2, status: "completed" }, timeout_ms: testTime(5000) }], lifecycle_controls: [{ control_id: "loss", kind: "server.sigkill", after_action_id: "captain-prompt-01", wait_for: { kind: "business_ref.available", reference: { type: "session", scope: "current" } }, timeout_ms: testTime(5000) }] }), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		const policy = { schema_version: 1, input_sha256: triggerSourceInputDigest(scenario), captain_user_turns: [{ source_action_id: "captain-prompt-01", message_entry_id: "message-captain-1", conversation_channel: "captain", turn_kind: "user" }], conversation_turns: [{ source_action_id: "send-report", conversation_channel: "captain", turn_ordinal: 2 }], inserted_turns: [] };
		const fixture = await attemptFixture("report-captain-authoring", scenario.scenario.scenario_id);
		let observedBrowserSend = false;
		try {
			const result = await withTriggerSourceCompatibility(scenario, policy, () => executeReplayAttempt({ mode: "authoring", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
                test_hooks: { async execute_action_command(command) {
                    if (contentKind === "native report" || command.action.kind !== "reopen_report.send_to_captain" || command.request.method !== "POST" || !command.request.path.endsWith("/captain-turns")) return command.execute(command.request);
                    const body = command.request.body as { payload: Record<string, unknown> };
                    const request = { ...command.request, body: { ...body, client_command_id: "client_command_web_report-test",
                        payload: contentKind === "plain text" ? { ...body.payload, input_content: { parts: [{ type: "text", text: "Inspect only, then ask before stopping the surviving command." }] } } : body.payload,
                    } };
                    // The same seam used by the browser: observe its actual outgoing command before native dispatch.
                    observedBrowserSend = true;
                    command.observe_dispatch?.(request);
                    const response = await command.execute(request);
                    if (contentKind === "browser report") expect(response).toMatchObject({ status: "accepted" });
                    return response;
                } },
            }));
            if (contentKind !== "native report") expect(observedBrowserSend, JSON.stringify(result)).toBe(true);
            if (contentKind === "plain text") {
                expect(result.status).toBe("failed");
                expect(existsSync(join(fixture.artifacts, "authoring-waiting-response.json"))).toBe(false);
                return;
            }
			expect(result, JSON.stringify(result)).toMatchObject({ status: "authoring_waiting_response", waiting: { coordinate: { channel_id: "captain", turn_ordinal: 2, call_ordinal: 1 } } });
			const handoff = JSON.parse(readFileSync(join(fixture.artifacts, "authoring-waiting-response.json"), "utf8"));
			expect(handoff.actual_request.input.some((item: { text?: string }) => item.text?.includes("Inspect only, then ask"))).toBe(true);
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, testTime(30000));

	it("exports the real child request when an Agent-return wait reaches a missing reply", async () => {
		const source = { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "worker" };
		const original = scenarioInput("strict_ready", [{ kind: "model_response", role: "assistant", entry_id: "spawn-response", channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, content: null, tool_calls: [{ tool_call_id: "worker", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Return a short result.", mode: "foreground" } }] }], { captainWait: { kind: "agent.returned", source }, acceptance: { required_causal_links: ["response_to_model_call"] } });
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, input_state: "authoring", actors: [...original.scenario.actors, { actor_key: "worker", expected_kind: "nimbling" }], channels: [...original.scenario.channels, { channel_id: "worker", kind: "spawned_agent", actor_key: "worker", parent_channel_id: "captain", parent_turn_ordinal: 1, parent_call_ordinal: 1, spawn_tool_call_id: "worker", expected_actor_kind: "nimbling" }] }), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		const fixture = await attemptFixture("agent-return-authoring", scenario.scenario.scenario_id);
		try {
			const result = await executeReplayAttempt({ mode: "authoring", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding });
			expect(result, JSON.stringify(result)).toMatchObject({ status: "authoring_waiting_response", waiting: { coordinate: { channel_id: "worker", turn_ordinal: 1, call_ordinal: 1 } } });
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, testTime(30000));

	it("closes the native host while its parent-side response provider is still held", async () => {
		const fixture = await attemptFixture("held-provider-close", "example-3-parallel-audit");
		let entered!: () => void, release!: () => void;
		const started = new Promise<void>(resolve => { entered = resolve; });
		const held = new Promise<void>(resolve => { release = resolve; });
		const adapter: ModelProviderAdapter = { id: "held-test", capabilities: () => ({}), async *stream() { entered(); await held; yield { kind: "completed", response: { status: "completed", assistant_text: "Released too late", tool_calls: [] } }; } };
		const config = join(fixture.root, "config.json"); writeFileSync(config, "{}");
		const skillHome = join(fixture.root, "skills"); mkdirSync(skillHome);
		let host: ProductHost | undefined;
		try {
			host = await startProductHost({ binding: fixture.binding, adapter, options: { workspaceRoot: fixture.binding.owned_paths.workspace, sessionId: "held-provider", host: "127.0.0.1", port: fixture.port, model: { provider_id: adapter.id, model_id: "native-test" }, globalConfigPath: config, skillUserHome: skillHome } });
			const pid = productHostIdentity(host)!.pid;
			const response = await fetch(`${host.url}/sessions/held-provider/captain-turns`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_command_id: "held-provider", payload: { conversation_id: "conversation_captain", message_text: "Wait for the provider", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } }) });
			expect(response.ok).toBe(true); await started;
			await host.close(); host = undefined;
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			release(); await host?.close(); attestReplayResourceRuntimeQuiescence(fixture.binding);
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, testTime(10000));

	it("accounts for a claimed but undelivered reply using the native process-loss result after SIGKILL", async () => {
		const source = strictCaptainScenario();
		const first = source.conversation.filter(entry => entry.turn_ordinal === 1);
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...source.scenario, input_state: "authoring", graph_bindings: source.scenario.graph_bindings.slice(0,1),
			actions: [source.scenario.actions[0], { ...source.scenario.actions[1], wait_for: { kind: "command.result", status: "accepted" } },
				{ action_id: "kill-claimed", kind: "ui.wait_for", target: { ref: { type: "session", scope: "current" } }, payload: {}, wait_for: { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 1, status: "running" }, timeout_ms: testTime(5000) },],
			lifecycle_controls: [{ control_id: "kill-claimed", kind: "server.sigkill", after_action_id: "kill-claimed", wait_for: { kind: "business_ref.available", reference: { type: "session", scope: "current" } }, timeout_ms: testTime(5000) }],
		}), [...first, { kind: "model_response", role: "assistant", entry_id: "claimed-before-kill", channel_id: "captain", turn_ordinal: 1, call_ordinal: 2, content: "This response must not arrive after the host dies.", tool_calls: [] }].map(entry => JSON.stringify(entry)).join("\n"));
		const policy = { schema_version: 1, input_sha256: triggerSourceInputDigest(scenario), captain_user_turns: [{ source_action_id: source.scenario.actions[1]!.action_id, message_entry_id: (first.find(entry => entry.kind === "message"))!.entry_id, conversation_channel: "captain", turn_kind: "user" }], inserted_turns: [] };
		const fixture = await attemptFixture("claimed-report-request", scenario.scenario.scenario_id);
		let claimed!: () => void, release!: () => void;
		const claimedBoundary = new Promise<void>(resolve => { claimed = resolve; });
		const delivery = new Promise<void>(resolve => { release = resolve; });
		let calls = 0;
		try {
			const result = await withTriggerSourceCompatibility(scenario, policy, () => executeReplayAttempt({ mode: "authoring", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
				test_hooks: {
					before_replay_response_delivery: async () => { if (++calls === 2) { claimed(); await delivery; } },
					before_action_boundary: async action => { if (action.action_id === "kill-claimed") await claimedBoundary; },
					after_action_boundary: action => { if (action.action_id === "kill-claimed") release(); },
				},
			}));
			expect(result, JSON.stringify(result)).toMatchObject({ status: "failed" });
			const consumption = JSON.parse(readFileSync(join(fixture.artifacts, "recording-consumption.json"), "utf8"));
			expect(consumption.counts).toEqual({ available: 0, claimed: 0, completed: 1, failed: 1, cancelled: 0, interrupted: 0 });
			expect(consumption.responses.find((row: { entry_id: string }) => row.entry_id === "claimed-before-kill")).toMatchObject({ state: "failed" });

		} finally {
			release(); await fixture.binding.stop_observation();
			await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, testTime(30000));

	it("retains Shell ownership when host SIGKILL arrives during a spawn grant", async () => {
		const fixture = await attemptFixture("sigkill-spawn-grant", "example-3-parallel-audit");
		const config = join(fixture.root, "global-config.json");
		writeFileSync(config, "{}");
		const skillHome = join(fixture.root, "skills");
		mkdirSync(skillHome);
		const toolCall: ModelToolCall = { tool_call_id: "pending-shell", tool_id: "tool:shell.exec", arguments_json: {
			command: nodeCommand("setInterval(() => {}, 1000); setTimeout(() => process.exit(1), 20000)"), mode: "foreground",
		} };
		const adapter: ModelProviderAdapter = { id: "spawn-grant-test", capabilities: () => ({}), async *stream() {
			yield { kind: "tool_call_completed", tool_call: toolCall };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: [toolCall] } };
		} };
		let host: ProductHost | undefined;
		let killed: Promise<void> | undefined;
		let request: Promise<Response | undefined> | undefined;
		const makeObserver = fixture.scope.createProcessSpawnObserver.bind(fixture.scope);
		const grant = vi.spyOn(fixture.scope, "createProcessSpawnObserver").mockImplementation((...args) => {
			const observer = makeObserver(...args);
			return { prepareSpawn(input) {
				const prepared = observer.prepareSpawn(input);
				// Ask for host loss after issuing the grant and before the worker receives it.
				queueMicrotask(() => { killed = hardKillProductHost(host!); void killed.catch(() => {}); });
				return prepared;
			} };
		});
		try {
			fixture.scope.markRuntimeStarted();
			host = await startProductHost({ binding: fixture.binding, adapter, options: {
				workspaceRoot: fixture.binding.owned_paths.workspace, sessionId: "spawn-grant", host: "127.0.0.1", port: fixture.port,
				model: { provider_id: adapter.id, model_id: "native-test" }, globalConfigPath: config, skillUserHome: skillHome,
			} });
			request = fetch(`${host.url}/sessions/spawn-grant/captain-turns`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
				client_command_id: "spawn-grant-request", payload: { message_text: "Start the command.", conversation_id: "conversation_captain",
					requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
			}) }).catch(() => undefined);
			await vi.waitFor(() => expect(killed).toBeDefined(), { timeout: testTime(5000) });
			await killed;
			expect((await fixture.scope.checkpointResourceFacts()).live).toEqual([
				expect.objectContaining({ command: "supervised_child", process_group_id: expect.any(Number) }),
			]);
		} finally {
			grant.mockRestore();
			await host?.close();
			await request;
			attestReplayResourceRuntimeQuiescence(fixture.binding);
			await fixture.binding.stop_observation();
			const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
			expect(cleanup).toMatchObject({ cleanup: { status: "completed", errors: [] }, ledger: { verified: { process_scope_empty: true } } });
		}
	}, testTime(20000));

	it("SIGKILLs only the product PID, leaving its background Shell alive and reporting loss after reopening", async () => {
		const fixture = await attemptFixture("isolated-shell-survives", "example-3-parallel-audit");
		const pidFile = join(fixture.binding.owned_paths.workspace, "surviving.pid");
		const config = join(fixture.root, "global-config.json"); writeFileSync(config, "{}");
		const skillHome = join(fixture.root, "skills"); mkdirSync(skillHome);
		const shellCalls = ["stop", "signal", "surviving"].map(name => ({ tool_call_id: `native-${name}`, tool_id: "tool:shell.exec", arguments_json: {
			command: nodeCommand(`require('fs').writeFileSync('${name}.pid', String(process.pid)); console.log('ready'); setInterval(() => {}, 1000)`), mode: "background",
		} }));
		const original = scenarioInput("strict_ready", [{ entry_id: "shell-response", channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, kind: "model_response", role: "assistant", content: null, tool_calls: shellCalls }]);
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, input_state: "authoring" }), original.conversation.map(entry => JSON.stringify(entry)).join("\n"));
		let calls = 0, host: ProductHost | undefined;
		let lastRequest: ModelRequest | undefined;
		const adapter: ModelProviderAdapter = { id: "isolated-native-test", capabilities: () => ({}), async *stream(request) {
			lastRequest = request.request;
			calls++;
			const toolCalls = calls === 1 ? shellCalls : [];
			for (const toolCall of toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
			yield { kind: "completed", response: { status: "completed", assistant_text: "The background command is running.", tool_calls: toolCalls } };
		} };
		const start = () => startProductHost({ binding: fixture.binding, adapter, options: {
			workspaceRoot: fixture.binding.owned_paths.workspace, sessionId: "isolated-shell", host: "127.0.0.1", port: fixture.port,
			model: { provider_id: adapter.id, model_id: "native-test" }, globalConfigPath: config, skillUserHome: skillHome,
		} });
		try {
			host = await start();
			const identity = productHostIdentity(host)!;
			const response = await fetch(`${host.url}/sessions/isolated-shell/captain-turns`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_command_id: "normalized_captain-prompt-01", payload: { message_text: "Build a no-provider normalized graph.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } }) });
			expect(response.ok, await response.clone().text()).toBe(true);
			await waitForCondition(() => {
				const db = host!.getSessionDb("isolated-shell")!;
				const failure = db.sqlite.prepare("SELECT error_json FROM tool_invocations WHERE error_json IS NOT NULL UNION ALL SELECT error_json FROM model_calls WHERE error_json IS NOT NULL").get();
				if (failure) throw new Error(JSON.stringify(failure));
				return existsSync(pidFile) && calls >= 2;
			}, 5000);
			const shellPid = Number(readFileSync(pidFile, "utf8"));
			expect(shellPid).not.toBe(identity.pid);
			const request = async (request: { method: string; path: string; body?: unknown }) => {
				const response = await fetch(`${host!.url}${request.path}`, { method: request.method, ...(request.body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(request.body) } : {}) });
				const body = await response.json(); expect(response.ok, JSON.stringify(body)).toBe(true); return body;
			};
			const control = (kind: string, payload: object) => executeExtendedAction({
				action: parseWebUIActions(JSON.stringify({ action_id: kind.replaceAll(".", "-"), kind, target: { ref: { type: "turn", scope: "for_channel", channel_id: "captain", turn_ordinal: 1 } }, payload, wait_for: { kind: "none" }, timeout_ms: 30000 }))[0]!,
				scenario, db: host!.getSessionDb("isolated-shell")!, request,
				signal_process: (ref, signal) => signalReplayOwnedProcess(fixture.binding, ref, signal),
			});
			await host.replayLifecycle!.waitForBackgroundWork();
			expect(await control("process.stop", { call_ordinal: 1, tool_call_id: "native-stop" })).toMatchObject({ status: "completed" });
			await waitForCondition(() => Boolean(host!.getSessionDb("isolated-shell")!.sqlite.prepare("SELECT 1 FROM turns WHERE turn_ordinal=2 AND status='completed'").get()), 5000);
			expect(await control("process.signal", { call_ordinal: 1, tool_call_id: "native-signal", signal: "SIGTERM" })).toMatchObject({ event_kind: "external_event", label: "External event" });
			await host.replayLifecycle!.waitForBackgroundWork();
			await waitForCondition(() => Boolean(host!.getSessionDb("isolated-shell")!.sqlite.prepare("SELECT 1 FROM turns WHERE turn_ordinal=3 AND status='completed'").get()), 5000);
			const policy = { schema_version: 1, input_sha256: triggerSourceInputDigest(scenario), captain_user_turns: [{ source_action_id: "captain-prompt-01", message_entry_id: "message-captain-1", conversation_channel: "captain", turn_kind: "user" }], inserted_turns: ["stop", "signal"].map((name, index) => ({ source: "runtime_notices", sources: [{ channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: `native-${name}` }], conversation_channel: "captain", turn_kind: "notification", handling: "requires_real_response", turn_ordinal: index + 4 })) };
			const db = host.getSessionDb("isolated-shell")!;
			const notices = db.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_ordinal>1 ORDER BY turn_ordinal").all() as { turn_id: string }[];
			expect(notices).toHaveLength(2);
			withTriggerSourceCompatibility(scenario, policy, () => {
				for (const [index, notice] of notices.entries()) expect(triggerCaptainTurnCoordinate(db, scenario, notice.turn_id, () => { throw new Error("No Graph source"); })).toBe(index + 4);
			});
			withTriggerSourceCompatibility(scenario, { ...policy, inserted_turns: policy.inserted_turns.slice(0, 1) }, () => {
				expect(() => triggerCaptainTurnCoordinate(db, scenario, notices[1]!.turn_id, () => "unused")).toThrow("one explicit");
			});
   const sourceDb=host.getSessionDb("isolated-shell")!;
   const sources=captureRuntimeReferenceSources(sourceDb,scenario,lastRequest!);
   const captured=sources.find(binding=>binding.kind==="process_ref"&&binding.source.tool_call_id==="native-surviving")!;
   expect(captured).toBeDefined();
   admitRuntimeReferences(scenario,{schema_version:1,scenario_id:scenario.scenario.scenario_id,bindings:[captured]});
   const targetCall=sourceDb.sqlite.prepare("SELECT model_call_id FROM model_calls ORDER BY rowid DESC LIMIT 1").get() as {model_call_id:string};
   const project=()=>materializeRuntimeReferences({scenario,db:host!.getSessionDb("isolated-shell")!,model_call_id:targetCall.model_call_id,response:{status:"completed",tool_calls:[{tool_call_id:"after-restart-stop",tool_id:"tool:shell.stop",arguments_json:{process_ref:captured.recorded_value}}]}});
   const beforeRestart=project();
   const unlistedScenario=parseScenarioInputDocuments(JSON.stringify(scenario.scenario),scenario.conversation.map(entry=>JSON.stringify(entry)).join("\n"));
   const projectUnlisted=()=>materializeRuntimeReferences({scenario:unlistedScenario,db:host!.getSessionDb("isolated-shell")!,model_call_id:targetCall.model_call_id,response:{status:"completed",tool_calls:[{tool_call_id:"unlisted-after-restart-stop",tool_id:"tool:shell.stop",arguments_json:{process_ref:captured.recorded_value}}]}});
   const beforeUnlistedRestart=projectUnlisted();
			await fixture.scope.observeNow();
			await hardKillProductHost(host); host = undefined;
			expect(() => process.kill(identity.pid, 0)).toThrow();
			expect(() => process.kill(shellPid, 0)).not.toThrow();
			host = await start();
   expect(project()).toEqual(beforeRestart);
   expect(projectUnlisted()).toEqual(beforeUnlistedRestart);
			const reports = await (await fetch(`${host.url}/sessions/isolated-shell/reopen-reports?include_resolved=true`)).json();
			expect(reports.reports).toEqual(expect.arrayContaining([expect.objectContaining({ exit_kind: "lost", sections: expect.arrayContaining([expect.objectContaining({ items: expect.arrayContaining([expect.objectContaining({ kind: "unknown_operation" })]) })]) })]));
			expect(() => process.kill(shellPid, 0)).not.toThrow();
			expect(await control("reopen_report.send_to_captain", { note: "Inspect only; the external command is still alive.", analysis_only: true })).toMatchObject({ status: "accepted" });
			await host.replayLifecycle!.waitForBackgroundWork();
			const reportTurn = host.getSessionDb("isolated-shell")!.sqlite.prepare("SELECT applied_turn_id FROM commands WHERE client_command_id='normalized_reopen_report-send_to_captain'").get() as { applied_turn_id: string };
			const reportDb = host.getSessionDb("isolated-shell")!;
			const proof = readReopenReportTurnProof(reportDb, reportTurn.applied_turn_id);
			expect(automaticCaptainTurnSource(proof, reportTurn.applied_turn_id)).toMatchObject({ kind: "reopen_report" });
			const otherTurn = (reportDb.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_ordinal=1").get() as { turn_id: string }).turn_id;
			expect(automaticCaptainTurnSource(proof, otherTurn)).toBeUndefined();
			expect(readReopenReportTurnProof(reportDb, otherTurn)).toBeUndefined();
			expect(await control("reopen_report.hand_back", { note: "Leave the unknown external command alone.", excluded_sources: [{ channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "native-surviving" }] })).toMatchObject({ status: "applied" });
		} finally {
			await host?.close();
			attestReplayResourceRuntimeQuiescence(fixture.binding);
			await fixture.binding.stop_observation();
			const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			expect(cleanup.cleanup.status).toBe("completed");
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, testTime(20000));
	it("starts a new native Run from the exact selected old attempt", async () => {
		const original = strictCaptainScenario({ flowNotices: true });
		const ref = { type: "graph_node", scope: "named", graph_binding_id: "graph-primary", name: "start_1" };
		const flowWait = { kind: "flow.status", flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: "graph-primary" }, status: "succeeded" };
		const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario,
			graph_bindings: original.scenario.graph_bindings.slice(0, 1),
			actions: [...original.scenario.actions.slice(0, 2),
				{ action_id: "confirm", kind: "graph.preview.confirm", target: { ref: { type: "preview", scope: "latest", graph_binding_id: "graph-primary" } }, payload: {}, wait_for: { kind: "none" }, timeout_ms: testTime(5000) },
				{ action_id: "run", kind: "graph.run.start", target: { ref: { type: "preview", scope: "latest", graph_binding_id: "graph-primary" } }, payload: {}, wait_for: flowWait, timeout_ms: testTime(5000) },
				{ action_id: "continue-exact", kind: "flow.continue_from", target: { ref }, payload: { run_ordinal: 1, attempt_ordinal: 1 }, wait_for: flowWait, timeout_ms: testTime(5000) },
			],
		}), [...original.conversation.filter(entry => entry.turn_ordinal < 4), { entry_id: "captain-done", channel_id: "captain", turn_ordinal: 1, call_ordinal: 2, kind: "model_response", role: "assistant", content: "Saved.", tool_calls: [] }].sort((a,b) => a.turn_ordinal - b.turn_ordinal || ("call_ordinal" in a ? a.call_ordinal : 0) - ("call_ordinal" in b ? b.call_ordinal : 0)).map(entry => JSON.stringify(entry)).join("\n"));
		const fixture = await attemptFixture("continue-exact-attempt", scenario.scenario.scenario_id);
		try {
			const result = await executeReplayAttempt({ mode: "strict", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding });
			expect(result, JSON.stringify(result)).toMatchObject({ status: "completed" });
			const { Database } = await import("bun:sqlite");
			const db = new Database(join(fixture.artifacts, "product-db", "session_normalized_session-create-01.sqlite"), { readonly: true });
			try {
				const runs = db.prepare("SELECT flow_run_id,continued_from_node_run_id FROM flow_runs ORDER BY created_at").all() as { flow_run_id: string; continued_from_node_run_id: string | null }[];
				expect(runs).toHaveLength(2);
				const continued = runs.find(run => run.continued_from_node_run_id !== null);
				expect(continued, JSON.stringify(runs)).toBeDefined();
				const node = db.prepare("SELECT flow_run_id,graph_node_id,attempt FROM node_runs WHERE node_run_id=?").get(continued!.continued_from_node_run_id!);
				expect(node).toMatchObject({ flow_run_id: runs.find(run => run !== continued)!.flow_run_id, graph_node_id: "start_1", attempt: 1 });
			} finally { db.close(); }
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, testTime(30000));

	it.each(["shell", "agent"] as const)("matches a Teammate's background %s return and rejects Run until its user-requested wrap-up completes", async kind => {
		const fixture = await attemptFixture(`teammate-busy-${kind}`, "example-3-parallel-audit");
		const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "editor" }] } }).start("start_1").end("end_1").edge("done", "start_1", "end_1").build();
		const exported = exportGraphSource({ name: "Busy Teammate graph", draft_graph: draft, execution_profile: { rerun: "safe", recovery: "restart", reason: "Native source-control test." } });
		if (!exported.ok) throw new Error(exported.reason);
		const create = { tool_call_id: "create-editor", tool_id: "tool:teammate.create", arguments_json: { id: "editor", name: "Editor", description: "Own background work", prompt: "Finish your background work when asked." } };
		const save = { tool_call_id: "create-graph", tool_id: "tool:graph.create", arguments_json: { source: exported.text } };
		const reply = (n: number, toolCalls: ModelToolCall[]) => ({ kind: "model_response", role: "assistant", entry_id: `captain-response-${n}`, channel_id: "captain", turn_ordinal: 1, call_ordinal: n, content: null, tool_calls: toolCalls });
		const channel = { channel_id: "editor", kind: "teammate_direct", actor_key: "editor", expected_actor_kind: "teammate", expected_teammate_id: "editor", created_by: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "create-editor" } };
		const charAction = (name: string) => ({ action_id: name, kind: "conversation.message.submit", message_entry_id: name, target: { ref: { type: "conversation", scope: "for_channel", channel_id: "editor" } }, payload: { mode: "queue" }, wait_for: { kind: "none" }, timeout_ms: testTime(5000) });
		const scenario = parseScenarioInputDocuments(JSON.stringify(baseScenario({ input_state: "authoring", actors: [{ actor_key: "captain", expected_kind: "captain" }, { actor_key: "editor", expected_kind: "teammate", teammate_id: "editor" }], channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }, channel], graph_bindings: [{ binding_id: "primary", source: { kind: "captain_graph_create_tool_result", captain_channel_id: "captain", turn_ordinal: 1, call_ordinal: 2, tool_call_id: "create-graph" } }], actions: [sessionCreateAction(), captainPromptAction(), charAction("start-editor"), { ...captainPromptAction("captain-run-busy"), action_id: "captain-run-busy" }, charAction("wrap-editor")] })), [captainMessage(), reply(1, [create]), reply(2, [save]), { ...captainMessage(), entry_id: "captain-run-busy", turn_ordinal: 2, content: "Try Run now." }, ...["start-editor", "wrap-editor"].map((entryId, i) => ({ kind: "message", role: "user", channel_id: "editor", entry_id: entryId, turn_ordinal: i + 1, content: i ? "Wrap up now and keep what is done." : "Start background work." }))].map(entry => JSON.stringify(entry)).join("\n"));
		let host: ProductHost | undefined;
		const counts = new Map<string, number>();
		const loop = "while [ ! -f release-teammate ] || [ ! -f allow-return ]; do sleep 0.05; done; printf finished";
		const adapter: ModelProviderAdapter = { id: "teammate-native-test", capabilities: () => ({}), async *stream(input) {
			const db = host!.getSessionDb("teammate-busy")!;
			const turnId = input.request.provenance!.turn_id!;
			const turn = db.sqlite.prepare("SELECT turn.turn_ordinal,actor.actor_kind FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id WHERE turn_id=?").get(turnId) as { turn_ordinal: number; actor_kind: string };
			const call = (counts.get(turnId) ?? 0) + 1; counts.set(turnId, call);
			let tools: ModelToolCall[] = [];
			if (turn.actor_kind === "captain" && turn.turn_ordinal === 1) tools = call === 1 ? [create] : call === 2 ? [save] : [];
			else if (turn.actor_kind === "captain" && turn.turn_ordinal === 2 && call === 1) tools = [{ tool_call_id: "run-busy", tool_id: "tool:graph.run", arguments_json: { graph_id: resolveScenarioGraphBinding(db, scenario, "primary") } }];
			else if (turn.actor_kind === "teammate" && turn.turn_ordinal === 1 && call === 1) tools = kind === "shell" ? [{ tool_call_id: "work", tool_id: "tool:shell.exec", arguments_json: { command: loop, mode: "background" } }] : [{ tool_call_id: "work", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Wait for release-teammate, then return.", mode: "background" } }];
			else if (turn.actor_kind === "teammate" && turn.turn_ordinal === 2 && call === 1) tools = [{ tool_call_id: "release-work", tool_id: "tool:file.write", arguments_json: { path: "release-teammate", content: "finish" } }];
			else if (turn.actor_kind === "nimbling" && call === 1) tools = [{ tool_call_id: "wait-work", tool_id: "tool:shell.exec", arguments_json: { command: loop, timeout_ms: testTime(10000) } }];
			for (const toolCall of tools) yield { kind: "tool_call_completed", tool_call: toolCall };
			yield { kind: "completed", response: { status: "completed", assistant_text: tools.length ? "" : "Finished this request.", tool_calls: tools } };
		} };
		const config = join(fixture.root, "config.json"); writeFileSync(config, "{}");
		const skillHome = join(fixture.root, "skills"); mkdirSync(skillHome);
		try {
			host = await startProductHost({ binding: fixture.binding, adapter, options: { workspaceRoot: fixture.binding.owned_paths.workspace, sessionId: "teammate-busy", host: "127.0.0.1", port: fixture.port, model: { provider_id: adapter.id, model_id: "native-test" }, globalConfigPath: config, skillUserHome: skillHome } });
			const db = host.getSessionDb("teammate-busy")!;
			const post = async (path: string, id: string, payload: object) => {
				const response = await fetch(`${host!.url}/sessions/teammate-busy${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_command_id: `normalized_${id}`, payload }) });
				const body = await response.json(); expect(response.ok, JSON.stringify(body)).toBe(true); return body;
			};
			const captain = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
			await post("/captain-turns", "captain-turn-01", { message_text: captainMessage().content, conversation_id: "conversation_captain", requested_by: captain });
			await waitForCondition(() => Boolean(host!.getSessionDb("teammate-busy")!.sqlite.prepare("SELECT 1 FROM turns WHERE actor_id='actor_captain' AND turn_ordinal=1 AND status='completed'").get()), 5000);
			const graph = resolveScenarioGraphBinding(db, scenario, "primary");
			const saved = resolveScenarioToolInvocation(db, scenario, { channel_id: "captain", turn_ordinal: 1, call_ordinal: 2, tool_call_id: "create-graph" });
			const previewId = (saved.result_json as { structured: { graph_preview_id: string } }).structured.graph_preview_id;
			const preview = await (await fetch(`${host.url}/sessions/teammate-busy/graph-previews/${previewId}`)).json();
			expect(await post("/graph-previews/confirm", "confirm-graph", { graph_id: graph, preview_id: previewId, confirmed: true, preview_hash: preview.preview_hash, source: "webui_graph_preview_confirm", requested_by: captain })).toMatchObject({ status: "completed" });
			await post("/teammates/editor/conversation", "open-editor", {});
			const owner = resolveScenarioChannelOwner(db, scenario, "editor");
			await post(`/conversations/${owner.conversation_id}/agent-messages`, "start-editor", { message: "Start background work." });
			const source = { channel_id: "editor", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "work" };
			await waitForCondition(() => readAsyncObservation(db, scenario, { kind: "tool.status", source, status: kind === "shell" ? "running" : "terminal" }).available, 5000);
			if (kind === "agent") expect(readAsyncObservation(db, scenario, { kind: "agent.returned", source }).available).toBe(false);
			await post("/captain-turns", "captain-run-busy", { message_text: "Try Run now.", conversation_id: "conversation_captain", requested_by: captain });
			await waitForCondition(() => readAsyncObservation(db, scenario, { kind: "tool.result", source: { channel_id: "captain", turn_ordinal: 2, call_ordinal: 1, tool_call_id: "run-busy" }, ok: false, code: "flow_teammates_busy" }).available, 5000);
			expect(await post("/graph/runs", "page-busy", { graph_id: graph, conversation_id: "conversation_captain", requested_by: captain })).toMatchObject({ status: "failed", error: { code: "flow_teammates_busy" } });
			expect(db.sqlite.prepare("SELECT count(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });
			await post(`/conversations/${owner.conversation_id}/agent-messages`, "wrap-editor", { message: "Wrap up now and keep what is done." });
			await waitForCondition(() => Boolean(db.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? AND turn_ordinal=2 AND status='completed'").get(owner.conversation_id)), 5000);
			writeFileSync(join(fixture.binding.owned_paths.workspace, "allow-return"), "The user-requested wrap-up Turn has completed.");
			await waitForCondition(() => readAsyncObservation(db, scenario, { kind: "notice.turn.completed", source }).available, 5000);
			if (kind === "agent") expect(readAsyncObservation(db, scenario, { kind: "agent.returned", source }).available).toBe(true);
			const policy = { schema_version: 1, input_sha256: triggerSourceInputDigest(scenario), captain_user_turns: [{ source_action_id: "captain-turn-01", message_entry_id: "msg-captain-user-01", conversation_channel: "captain", turn_kind: "user" }, { source_action_id: "captain-run-busy", message_entry_id: "captain-run-busy", conversation_channel: "captain", turn_kind: "user" }], conversation_turns: [{ source_action_id: "start-editor", conversation_channel: "editor", turn_ordinal: 1 }, { source_action_id: "wrap-editor", conversation_channel: "editor", turn_ordinal: 2 }], inserted_turns: [{ source: "runtime_notices", sources: [source], conversation_channel: "editor", turn_kind: "notification", handling: "requires_real_response", turn_ordinal: 7 }] };
			withTriggerSourceCompatibility(scenario, policy, () => {
				const notice = db.sqlite.prepare("SELECT turn_id FROM turns WHERE conversation_id=? AND turn_ordinal=3").get(owner.conversation_id) as { turn_id: string };
				expect(triggerCaptainTurnCoordinate(db, scenario, notice.turn_id, () => graph, "editor")).toBe(7);
			});
			expect(await post("/graph/runs", "page-after-wrap", { graph_id: graph, conversation_id: "conversation_captain", requested_by: captain })).toMatchObject({ status: "accepted" });
			await waitForCondition(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='succeeded'").get()), 5000);
			expect(db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
		} finally {
			await host?.close(); attestReplayResourceRuntimeQuiescence(fixture.binding);
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, testTime(20000));

});

it("maps a recorded background Shell reference on two fresh authoring and two strict attempts", async () => {
 const reply = (n: number, toolCalls: ModelToolCall[]) => ({ kind: "model_response", role: "assistant", entry_id: `refs-${n}`, channel_id: "captain", turn_ordinal: 1, call_ordinal: n, content: toolCalls.length ? null : "Stopped the owned command.", tool_calls: toolCalls });
 const start = { tool_call_id: "books-server", tool_id: "tool:shell.exec", arguments_json: { command: nodeCommand("setInterval(() => {}, 1000)"), mode: "background" } };
 const seedBase = scenarioInput("strict_ready", [reply(1, [start])], { captainWait: { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 1, status: "completed" }, acceptance: { required_causal_links: ["response_to_model_call"] } });
 const seed = parseScenarioInputDocuments(JSON.stringify({ ...seedBase.scenario, input_state: "authoring" }), seedBase.conversation.map(entry => JSON.stringify(entry)).join("\n"));
 const source = { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: start.tool_call_id };
 let recorded = "";
 let capturedManifest: unknown;
 const nativeRefs: string[] = [];
 for (const [index, mode] of (["authoring", "authoring", "authoring", "strict", "strict"] as const).entries()) {
  const fixture = await attemptFixture(`runtime-ref-${index}`, seed.scenario.scenario_id);
  try {
   if (index === 0) {
    const captured = await executeReplayAttempt({ mode: "authoring", run_id: fixture.runId, scenario_input: seed, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding });
    expect(captured.status).toBe("authoring_waiting_response");
    const db = new Database(join(fixture.artifacts, "product-db", "session_normalized_session-create-01.sqlite"), { readonly: true });
    try { recorded = (db.query("SELECT process_ref FROM shell_processes").get() as {process_ref:string}).process_ref; }
    finally { db.close(); }
    capturedManifest = JSON.parse(readFileSync(join(fixture.artifacts, "runtime-reference-sources.json"), "utf8")).manifest;
    expect(capturedManifest).toMatchObject({bindings:expect.arrayContaining([{kind:"process_ref",recorded_value:recorded,source,result_path:["structured","process_ref"]}])});
   } else {
    const entries = [reply(1, [start]), reply(2, [{ tool_call_id: "stop-books", tool_id: "tool:shell.stop", arguments_json: { process_ref: recorded } }]), reply(3, [])];
    const complete = scenarioInput("strict_ready", entries, { captainWait: { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 1, status: "completed" }, acceptance: { required_causal_links: ["response_to_model_call"] } });
    const directory = join(fixture.root, "recording"); mkdirSync(directory);
    writeFileSync(join(directory, "scenario.json"), JSON.stringify(complete.scenario));
    const text = complete.conversation.map(entry => JSON.stringify(entry)).join("\n");
    writeFileSync(join(directory, "conversation.jsonl"), text);
    writeFileSync(`${directory}.runtime-references.json`, JSON.stringify(capturedManifest));
    const loaded = loadScenarioInput(directory);
    const result = await executeReplayAttempt({ mode, run_id: fixture.runId, scenario_input: loaded, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding });
    const db = new Database(join(fixture.artifacts, "product-db", "session_normalized_session-create-01.sqlite"), { readonly: true });
    try {
     const processRef = (db.query("SELECT process_ref FROM shell_processes").get() as {process_ref:string}).process_ref;
     nativeRefs.push(processRef); expect(processRef).not.toBe(recorded);
     const stopped = db.query("SELECT item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_id='tool:shell.stop'").get() as {json_body:string};
     expect(JSON.parse(stopped.json_body)).toMatchObject({ ok: true });
     const sent = db.query("SELECT item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.source_tool_call_item_id WHERE tool.tool_id='tool:shell.stop'").get() as {json_body:string};
     expect(JSON.parse(sent.json_body).arguments_json).toEqual({ process_ref: processRef });
    } finally { db.close(); }
    expect(result, JSON.stringify(result)).toMatchObject({ status: "completed" });
    expect(readFileSync(join(directory, "conversation.jsonl"), "utf8")).toBe(text);
   }
  } finally {
   await fixture.binding.stop_observation();
   await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
   rmSync(fixture.root, { recursive: true, force: true });
  }
 }
 expect(new Set(nativeRefs).size).toBe(4);
}, testTime(60000));

function backgroundAgentScenario(parentKind: "captain" | "teammate", stage: "child_cut" | "notice_cut" | "completed", admissionWait: "agent.returned" | "tool.result" = "agent.returned") {
	const parent = parentKind === "captain" ? "captain" : "editor";
	const source = { channel_id: parent, turn_ordinal: 1, call_ordinal: 1, tool_call_id: "background-worker" };
	const response = (channelId: string, n: number, toolCalls: ModelToolCall[]) => ({ kind: "model_response", role: "assistant", entry_id: `${channelId}-${n}`, channel_id: channelId, turn_ordinal: 1, call_ordinal: n, content: toolCalls.length ? null : "The Agent is working independently.", tool_calls: toolCalls });
	const create = { tool_call_id: "create-editor", tool_id: "tool:teammate.create", arguments_json: { id: "editor", name: "Editor", description: "Own background work", prompt: "Delegate the bounded task." } };
	const editor = { channel_id: "editor", kind: "teammate_direct", actor_key: "editor", expected_actor_kind: "teammate", expected_teammate_id: "editor", created_by: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "create-editor" } };
	const wait = stage === "child_cut" ? admissionWait === "tool.result" ? { kind: "tool.result", source, ok: true } : { kind: "agent.returned", source } : { kind: "command.result", status: "completed" };
	const teammateWait = stage === "child_cut" ? wait : { kind: "conversation.turn.status", channel_id: parent, turn_ordinal: 1, status: "completed" };
	const startEditor = { action_id: "start-editor", kind: "conversation.message.submit", message_entry_id: "start-editor", target: { ref: { type: "conversation", scope: "for_channel", channel_id: "editor" } }, payload: { mode: "queue" }, wait_for: teammateWait, timeout_ms: testTime(5000) };
	const scenario = parseScenarioInputDocuments(JSON.stringify(baseScenario({
		input_state: stage === "completed" ? "strict_ready" : "authoring", graph_bindings: [],
		actors: [{ actor_key: "captain", expected_kind: "captain" }, ...(parentKind === "teammate" ? [{ actor_key: "editor", expected_kind: "teammate", teammate_id: "editor" }] : []), { actor_key: "worker", expected_kind: "nimbling" }],
		channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }, ...(parentKind === "teammate" ? [editor] : []), { channel_id: "worker", kind: "spawned_agent", actor_key: "worker", parent_channel_id: parent, parent_turn_ordinal: 1, parent_call_ordinal: 1, spawn_tool_call_id: "background-worker", expected_actor_kind: "nimbling" }],
		actions: [sessionCreateAction(), { ...captainPromptAction(), wait_for: parentKind === "captain" ? wait : { kind: "command.result", status: "completed" } }, ...(parentKind === "teammate" ? [startEditor] : []), ...(stage === "child_cut" ? [] : [{ action_id: "wait-background-notice", kind: "ui.wait_for", target: { ref: { type: "session", scope: "current" } }, payload: {}, wait_for: { kind: "notice.turn.completed", source }, timeout_ms: testTime(5000) }])],
	})), [captainMessage(), ...(parentKind === "teammate" ? [response("captain", 1, [create]), response("captain", 2, []), { kind: "message", role: "user", entry_id: "start-editor", channel_id: "editor", turn_ordinal: 1, content: "Delegate a bounded background task." }] : []), response(parent, 1, [{ tool_call_id: "background-worker", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Return a short result.", mode: "background" } }]), ...(stage === "child_cut" ? [] : [response(parent, 2, []), response("worker", 1, [{ tool_call_id: "wait-release", tool_id: "tool:shell.exec", arguments_json: { command: "while [ ! -f release-worker ]; do sleep 0.02; done; printf released", mode: "foreground" } }]), response("worker", 2, []), ...(stage === "completed" ? [{ ...response(parent, 1, []), entry_id: "background-notice-result", turn_ordinal: 2 }] : [])])].map(entry => JSON.stringify(entry)).join("\n"));
	return { scenario, parent, source };
}

for (const admissionWait of ["agent.returned", "tool.result"] as const) it.each(["captain", "teammate"] as const)(`exports a %s background Agent admission at the real missing child request (${admissionWait})`, async parentKind => {
	const { scenario } = backgroundAgentScenario(parentKind, "child_cut", admissionWait);
	const fixture = await attemptFixture(`background-admission-${parentKind}-${admissionWait}`, scenario.scenario.scenario_id);
	try {
		const result = await executeReplayAttempt({ mode: "authoring", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding });
		expect(result, JSON.stringify({ status: result.status, failed: result.causal_report.links.filter(link => link.status === "failed") })).toMatchObject({ status: "authoring_waiting_response", waiting: { coordinate: { channel_id: "worker", turn_ordinal: 1, call_ordinal: 1 } } });
		expect(result.causal_report.links.find(link => link.link_id === `agent-admission:${parentKind === "captain" ? "captain" : "editor"}-1:background-worker`)).toMatchObject({ status: "verified", target: { kind: "background_admission" } });
		expect(result.causal_report.links.find(link => link.link_id === `agent:${parentKind === "captain" ? "captain" : "editor"}-1:background-worker`)).toMatchObject({ status: "inapplicable", target: { kind: "background_result_delivery" } });

	} finally {
		await fixture.binding.stop_observation();
		const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
		expect(cleanup).toMatchObject({ cleanup: { status: "completed", errors: [] }, ledger: { verified: { process_scope_empty: true, owned_paths_removed: true, ports: [{ host: "127.0.0.1", port: fixture.port, released: true }] } } });
		rmSync(fixture.root, { recursive: true, force: true });
	}
}, testTime(30000));

for (const stage of ["notice_cut", "completed"] as const) it.each(["captain", "teammate"] as const)(`validates %s background Agent terminal delivery (${stage})`, async parentKind => {
	const { scenario, parent, source } = backgroundAgentScenario(parentKind, stage);
	const fixture = await attemptFixture(`background-${parentKind}-${stage}`, scenario.scenario.scenario_id);
	const requests: { id: string; request: ModelRequest }[] = [];
	try {
		const result = await withTriggerSourceCompatibility(scenario, {
			schema_version: 1, input_sha256: triggerSourceInputDigest(scenario),
			captain_user_turns: [{ source_action_id: "captain-turn-01", message_entry_id: "msg-captain-user-01", conversation_channel: "captain", turn_kind: "user" }],
			conversation_turns: parentKind === "teammate" ? [{ source_action_id: "start-editor", conversation_channel: "editor", turn_ordinal: 1 }] : [],
			inserted_turns: [{ source: "runtime_notices", sources: [source], conversation_channel: parent, turn_kind: "notification", handling: "requires_real_response", turn_ordinal: 2 }],
		}, () => executeReplayAttempt({ mode: stage === "completed" ? "strict" : "authoring", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
			test_hooks: {
				on_model_request(input) { requests.push({ id: input.model_call_id, request: input.request }); },
				after_action_boundary(action) {
					if (action.action_id === (parentKind === "captain" ? "captain-turn-01" : "start-editor")) writeFileSync(join(fixture.binding.owned_paths.workspace, "release-worker"), "released");
				},
			},
		}));
		expect(result, JSON.stringify({ status: result.status, code: "failure_code" in result ? result.failure_code : null, failures: result.causal_report.failures, links: result.causal_report.links.filter(link => link.status === "failed") })).toMatchObject(stage === "completed" ? { status: "completed" } : { status: "authoring_waiting_response", waiting: { coordinate: { channel_id: parent, turn_ordinal: 2, call_ordinal: 1 } } });
		expect(result.causal_report.links.find(link => link.link_id === `agent:${parent}-1:background-worker`)).toMatchObject({ status: "verified", target: { kind: "background_result_delivery" } });
		const notice = requests.find(({ request }) => request.input.some(item => item.text?.includes("[Runtime notice, not a user message]") && item.text.includes("background")));
		expect(notice).toBeDefined();
		const carrier = result.causal_report.links.find(link => link.link_id === `agent:${parent}-1:background-worker`)!.target.id;
		expect(notice!.request.input.some(item => item.provenance?.ref === carrier)).toBe(true);
	} finally {
		await fixture.binding.stop_observation();
		const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
		expect(cleanup).toMatchObject({ cleanup: { status: "completed", errors: [] }, ledger: { verified: { process_scope_empty: true, owned_paths_removed: true, ports: [{ host: "127.0.0.1", port: fixture.port, released: true }] } } });
		rmSync(fixture.root, { recursive: true, force: true });
	}
}, testTime(30000));

function restartInterruptedToolScenario(owner: "captain" | "nimbling") {
    const child = owner === "nimbling";
    const response = (channelId: string, toolCalls: ModelToolCall[]) => ({ kind: "model_response", role: "assistant", entry_id: `restart-${channelId}-1`, channel_id: channelId, turn_ordinal: 1, call_ordinal: 1, content: null, tool_calls: toolCalls });
    const shell = { tool_call_id: "restart-command", tool_id: "tool:shell.exec", arguments_json: { command: nodeCommand("setInterval(() => {}, 1000)"), mode: "foreground" } };
    const original = scenarioInput("strict_ready", [response("captain", [child ? { tool_call_id: "restart-child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Run the long bounded command until host loss.", mode: "foreground" } } : shell])], {
        captainWait: { kind: "none" },
        acceptance: { required_causal_links: ["response_to_model_call", "model_to_tool"] },
    });
    return parseScenarioInputDocuments(JSON.stringify({ ...original.scenario,
        actions: original.scenario.actions.map(action => action.action_id === "captain-prompt-01" ? { ...action, wait_for: { kind: "tool.status", source: { channel_id: child ? "worker" : "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "restart-command" }, status: "running" } } : action),
        actors: [...original.scenario.actors, ...(child ? [{ actor_key: "worker", expected_kind: "nimbling" }] : [])],
        channels: [...original.scenario.channels, ...(child ? [{ channel_id: "worker", kind: "spawned_agent", actor_key: "worker", parent_channel_id: "captain", parent_turn_ordinal: 1, parent_call_ordinal: 1, spawn_tool_call_id: "restart-child", expected_actor_kind: "nimbling" }] : [])],
        lifecycle_controls: [{ control_id: "foreground-loss", kind: "server.sigkill", after_action_id: "captain-prompt-01", wait_for: { kind: "business_ref.available", reference: { type: "session", scope: "current" } }, timeout_ms: testTime(5000) }],
    }), [...original.conversation, ...(child ? [response("worker", [shell])] : [])].map(entry => JSON.stringify(entry)).join("\n"));
}

it.each(["captain", "nimbling"] as const)("authenticates a %s foreground command interrupted only by the declared SIGKILL and reopening", async owner => {
    const scenario = restartInterruptedToolScenario(owner);
    const fixture = await attemptFixture(`restart-foreground-${owner}`, scenario.scenario.scenario_id);
    try {
        const result = await executeReplayAttempt({ mode: "strict", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding });
        expect(result, JSON.stringify(result)).toMatchObject({ status: "completed" });
        expect(result.causal_report.links.find(link => link.link_id === `tool:restart-${owner === "captain" ? "captain" : "worker"}-1:restart-command`)).toMatchObject({ status: "verified" });
        expect(result.causal_report.links.find(link => link.link_id === `followup:restart-${owner === "captain" ? "captain" : "worker"}-1:restart-command`)).toMatchObject({ status: "inapplicable", target: { kind: "model_request", id: "host_restart_interrupted_turn" } });
    } finally {
        await fixture.binding.stop_observation();
        const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
        expect(cleanup).toMatchObject({ cleanup: { status: "completed", errors: [] }, ledger: { verified: { process_scope_empty: true, owned_paths_removed: true, ports: [{ host: "127.0.0.1", port: fixture.port, released: true }] } } });
        rmSync(fixture.root, { recursive: true, force: true });
    }
}, testTime(30000));

it.each(["page", "page browser identity", "restart.resolve", "wrong action", "wrong channel"] as const)("routes a native report handback to its exact action and recipient (%s)", async sourceKind => {
    const viaTool = !sourceKind.startsWith("page");
    const mismatch = sourceKind.startsWith("wrong");
    const raw = restartInterruptedToolScenario(viaTool ? "nimbling" : "captain");
    // A direct named Teammate has a real retry boundary; Nimblings do not restart on handback alone.
    const original = !viaTool ? raw : parseScenarioInputDocuments(JSON.stringify({ ...raw.scenario,
        actors: [{ actor_key: "captain", expected_kind: "captain" }, { actor_key: "worker", expected_kind: "teammate", teammate_id: "report-worker" }],
        channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }, { channel_id: "worker", kind: "teammate_direct", actor_key: "worker", expected_actor_kind: "teammate", expected_teammate_id: "report-worker", created_by: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "make-worker" } }],
        actions: [...raw.scenario.actions.map(action => action.action_id === "captain-prompt-01" ? { ...action, wait_for: { kind: "command.result", status: "completed" } } : action), { action_id: "start-worker", kind: "conversation.message.submit", message_entry_id: "start-worker", target: { ref: { type: "conversation", scope: "for_channel", channel_id: "worker" } }, payload: { mode: "queue" }, wait_for: { kind: "tool.status", source: { channel_id: "worker", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "restart-command" }, status: "running" }, timeout_ms: testTime(5000) }],
        lifecycle_controls: raw.scenario.lifecycle_controls.map(control => ({ ...control, after_action_id: "start-worker" })),
    }), raw.conversation.flatMap<unknown>(entry => entry.entry_id === "restart-captain-1" ? [
        { ...entry, tool_calls: [{ tool_call_id: "make-worker", tool_id: "tool:teammate.create", arguments_json: { id: "report-worker", name: "Report worker", description: "Resume when handed back.", prompt: "Inspect the report before continuing." } }] },
        { ...entry, entry_id: "restart-captain-done", call_ordinal: 2, content: "Teammate ready.", tool_calls: [] },
        { kind: "message", role: "user", entry_id: "start-worker", channel_id: "worker", turn_ordinal: 1, content: "Run the long command." },
    ] : [entry]).map(entry => JSON.stringify(entry)).join("\n"));
    const source = { channel_id: "captain", turn_ordinal: 2, call_ordinal: 1, tool_call_id: "resolve" };
    const reportAction = { action_id: "send-report", kind: "reopen_report.send_to_captain", target: { ref: { type: "turn", scope: "for_channel", channel_id: viaTool ? "worker" : "captain", turn_ordinal: 1 } }, payload: { note: "Hand the interrupted worker its report." }, wait_for: { kind: "conversation.turn.status", channel_id: viaTool ? "worker" : "captain", turn_ordinal: 2, status: "completed" }, timeout_ms: testTime(5000) };
    const handbackAction = { action_id: "hand-back", kind: "reopen_report.hand_back", target: { ref: { type: "turn", scope: "for_channel", channel_id: "captain", turn_ordinal: 1 } }, payload: {}, wait_for: { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 2, status: "completed" }, timeout_ms: testTime(5000) };
    const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, input_state: "strict_ready", actions: [...original.scenario.actions, viaTool ? reportAction : handbackAction] }), [...original.conversation, ...(viaTool ? [
        { kind: "model_response", role: "assistant", entry_id: "handback-resolve", channel_id: "captain", turn_ordinal: 2, call_ordinal: 1, content: null, tool_calls: [{ tool_call_id: "resolve", tool_id: "tool:restart.resolve", arguments_json: { remaining: "hand_back" } }] },
        { kind: "model_response", role: "assistant", entry_id: "handback-captain-done", channel_id: "captain", turn_ordinal: 2, call_ordinal: 2, content: "Report handed back.", tool_calls: [] },
    ] : []), { kind: "model_response", role: "assistant", entry_id: "handback-recipient-done", channel_id: viaTool ? "worker" : "captain", turn_ordinal: 2, call_ordinal: 1, content: "Received the report.", tool_calls: [] }].map(entry => JSON.stringify(entry)).join("\n"));
    const channel = viaTool ? "worker" : "captain";
    const policy = { schema_version: 1, input_sha256: triggerSourceInputDigest(scenario), captain_user_turns: [{ source_action_id: "captain-prompt-01", message_entry_id: "message-captain-1", conversation_channel: "captain", turn_kind: "user" }], conversation_turns: viaTool ? [{ source_action_id: "start-worker", conversation_channel: "worker", turn_ordinal: 1 }, { source_action_id: "send-report", conversation_channel: "captain", turn_ordinal: 2 }] : [], inserted_turns: [{ source: "report_handback", handback_action: viaTool ? { kind: "tool", source: sourceKind === "wrong action" ? { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "make-worker" } : source } : { kind: "action", source_action_id: "hand-back" }, conversation_channel: sourceKind === "wrong channel" ? "captain" : channel, turn_ordinal: sourceKind === "wrong channel" ? 3 : 2, turn_kind: "notification", handling: "requires_real_response" }] };
    if (sourceKind === "wrong channel") {
        expect(() => validateTriggerSourcePolicy(scenario, policy)).toThrow("explicit trigger");
        return;
    }
    validateTriggerSourcePolicy(scenario, policy);
    const fixture = await attemptFixture(`report-handback-${viaTool ? "tool" : "page"}`, scenario.scenario.scenario_id);
    const nativeReceipts: unknown[] = [];
    try {
        const result = await withTriggerSourceCompatibility(scenario, policy, () => executeReplayAttempt({ mode: "strict", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
            ...(sourceKind === "page browser identity" ? { test_hooks: { execute_action_command: async (command: { action: { kind: string }; request: import("../../../tooling/replay/engine/runtime").AppServerRequest; execute(request: import("../../../tooling/replay/engine/runtime").AppServerRequest): Promise<unknown> }) => {
             if (command.action.kind !== "reopen_report.hand_back" || command.request.method !== "POST" || !command.request.path.endsWith("/reopen-reports/hand-back")) return command.execute(command.request);
             const { handBackCommand } = await import("../../../../webUI/sessions/reopenHandback");
             const payload = (command.request.body as { payload: { report_ids: number[]; excluded_items?: never[]; note?: string } }).payload;
             const body = handBackCommand({ report_ids: payload.report_ids, ...(payload.excluded_items ? { excluded_items: payload.excluded_items } : {}) }, payload.note ?? "");
             expect(body.client_command_id).not.toBe("normalized_hand-back");
             const receipt = await command.execute({ ...command.request, body });
             nativeReceipts.push(receipt);
             return receipt;
            } } } : {}) }));
        if (sourceKind === "page browser identity") expect(nativeReceipts).toHaveLength(1);
        expect(result, JSON.stringify(result)).toMatchObject({ status: mismatch ? "failed" : "completed" });
        if (!mismatch) expect(result.causal_report.links.find(link => link.link_id === "response:handback-recipient-done")).toMatchObject({ status: "verified" });
    } finally {
        await fixture.binding.stop_observation();
        const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
        expect(cleanup).toMatchObject({ cleanup: { status: "completed", errors: [] } });
        rmSync(fixture.root, { recursive: true, force: true });
    }
}, testTime(30000));

it.each(["captain", "teammate"] as const)("validates a %s background child interrupted into the native restart report without ordinary delivery", async parentKind => {
    const original = backgroundAgentScenario(parentKind, "notice_cut").scenario;
    const waitAction = { action_id: "wait-child-command", kind: "ui.wait_for", target: { ref: { type: "session", scope: "current" } }, payload: {}, wait_for: { kind: "tool.status", source: { channel_id: "worker", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "wait-release" }, status: "running" }, timeout_ms: testTime(5000) };
    const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario, input_state: "strict_ready",
        actions: [...original.scenario.actions.filter(action => action.action_id !== "wait-background-notice"), waitAction],
        lifecycle_controls: [{ control_id: "background-loss", kind: "server.sigkill", after_action_id: "wait-child-command", wait_for: { kind: "business_ref.available", reference: { type: "session", scope: "current" } }, timeout_ms: testTime(5000) }],
    }), original.conversation.filter(entry => !(entry.channel_id === "worker" && entry.kind === "model_response" && entry.call_ordinal === 2)).map(entry => JSON.stringify(entry)).join("\n"));
    const fixture = await attemptFixture(`background-restart-${parentKind}`, scenario.scenario.scenario_id);
    try {
        const result = await executeReplayAttempt({ mode: "strict", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding });
        expect(result, JSON.stringify(result)).toMatchObject({ status: "completed" });
        expect(result.causal_report.links.find(link => link.link_id === `agent:${parentKind === "captain" ? "captain" : "editor"}-1:background-worker`)).toMatchObject({ status: "verified", target: { kind: "background_restart_report" } });
        const db = new Database(join(fixture.artifacts, "product-db", "session_normalized_session-create-01.sqlite"), { readonly: true });
        try {
            expect(db.query("SELECT * FROM agent_spawn_deliveries").all()).toEqual([]);
            expect(db.query("SELECT status FROM turns WHERE actor_id IN (SELECT actor_id FROM actors WHERE actor_kind='nimbling')").all()).toEqual([{ status: "interrupted" }]);
        } finally { db.close(); }
    } finally {
        await fixture.binding.stop_observation();
        const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
        expect(cleanup).toMatchObject({ cleanup: { status: "completed", errors: [] } });
        rmSync(fixture.root, { recursive: true, force: true });
    }
}, testTime(30000));

it("keeps agent.stop as an ordinary delivered result, with no host-loss exception", async () => {
    const fixture = await attemptFixture("agent-stop-delivery", "example-3-parallel-audit");
    let host: ProductHost | undefined;
    const calls = new Map<string, number>();
    const requests: ModelRequest[] = [];
    const adapter: ModelProviderAdapter = { id: "native-stop-counterexample", capabilities: () => ({}), async *stream(input) {
        requests.push(input.request);
        const turnId = input.request.provenance!.turn_id!;
        const db = host!.getSessionDb("stop-counterexample")!;
        const turn = db.sqlite.prepare("SELECT actor.actor_kind FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id WHERE turn_id=?").get(turnId) as { actor_kind: string };
        const call = (calls.get(turnId) ?? 0) + 1; calls.set(turnId, call);
        let tools: ModelToolCall[] = [];
        if (turn.actor_kind === "nimbling" && call === 1) tools = [{ tool_call_id: "wait", tool_id: "tool:shell.exec", arguments_json: { command: "touch child-started; while :; do sleep 1; done", mode: "foreground" } }];
        else if (turn.actor_kind === "captain" && call === 1) tools = [{ tool_call_id: "spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Wait for a stop.", mode: "background" } }];
        else if (turn.actor_kind === "captain" && call === 2) tools = [{ tool_call_id: "await-child", tool_id: "tool:shell.exec", arguments_json: { command: "while [ ! -f child-started ]; do sleep 0.02; done", mode: "foreground" } }];
        else if (turn.actor_kind === "captain" && call === 3) {
            const spawn = db.sqlite.prepare("SELECT agent_spawn_id FROM agent_spawns").get() as { agent_spawn_id: string };
            tools = [{ tool_call_id: "stop", tool_id: "tool:agent.stop", arguments_json: { agent_spawn_id: spawn.agent_spawn_id } }];
        }
        for (const toolCall of tools) yield { kind: "tool_call_completed", tool_call: toolCall };
        yield { kind: "completed", response: { status: "completed", assistant_text: tools.length ? "" : "Acknowledged the stop result.", tool_calls: tools } };
    } };
    const config = join(fixture.root, "config.json"); writeFileSync(config, "{}");
    const skillHome = join(fixture.root, "skills"); mkdirSync(skillHome);
    try {
        host = await startProductHost({ binding: fixture.binding, adapter, options: { workspaceRoot: fixture.binding.owned_paths.workspace, sessionId: "stop-counterexample", host: "127.0.0.1", port: fixture.port, model: { provider_id: adapter.id, model_id: "native-test" }, globalConfigPath: config, skillUserHome: skillHome } });
        const db = host.getSessionDb("stop-counterexample")!;
        const response = await fetch(`${host.url}/sessions/stop-counterexample/captain-turns`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_command_id: "stop-counterexample", payload: { message_text: "Delegate and then stop the owned background round.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } }) });
        expect(response.ok).toBe(true);
        await waitForCondition(() => Boolean(db.sqlite.prepare("SELECT 1 FROM turns WHERE actor_id='actor_captain' AND turn_ordinal=1 AND status='completed'").get()), 5000);
        const spawn = db.sqlite.prepare("SELECT agent_spawn_id,child_turn_id FROM agent_spawns").get() as { agent_spawn_id: string; child_turn_id: string };
        expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(spawn.child_turn_id)).toMatchObject({ status: "cancelled" });
        const deliveries = db.sqlite.prepare("SELECT item_id FROM agent_spawn_deliveries WHERE agent_spawn_id=?").all(spawn.agent_spawn_id) as { item_id: string }[];
        expect(deliveries).toHaveLength(1);
        expect(requests.some(request => request.input.some(item => item.provenance?.ref === deliveries[0]!.item_id))).toBe(true);
        expect(db.sqlite.prepare("SELECT 1 FROM events WHERE event_type='runtime_epoch.reopen_reported'").get()).toBeNull();
    } finally {
        await host?.close(); attestReplayResourceRuntimeQuiescence(fixture.binding);
        await fixture.binding.stop_observation();
        const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
        expect(cleanup).toMatchObject({ cleanup: { status: "completed", errors: [] } });
        rmSync(fixture.root, { recursive: true, force: true });
    }
}, testTime(30000));

it("authenticates a Nimbling's next real input after handback without inventing another spawn", async () => {
    const raw = backgroundAgentScenario("captain", "notice_cut").scenario;
    const handback = (actionId: string) => ({ action_id: actionId, kind: "reopen_report.hand_back", target: { ref: { type: "turn", scope: "for_channel", channel_id: "worker", turn_ordinal: 1 } }, payload: {}, wait_for: { kind: "none" }, timeout_ms: testTime(5000) });
    const scenario = parseScenarioInputDocuments(JSON.stringify({ ...raw.scenario, actions: [...raw.scenario.actions.filter(action => action.action_id !== "wait-background-notice"), handback("hand-back"), handback("other-hand-back")] }), raw.conversation.map(entry => JSON.stringify(entry)).join("\n"));
    const fixture = await attemptFixture("nimbling-handback-input", scenario.scenario.scenario_id);
    let host: ProductHost | undefined;
    let childTurn = "", captainCalls = 0;
    const received: AdapterStreamInput[] = [];
    const adapter: ModelProviderAdapter = { id: "native-nimbling-handback", capabilities: () => ({}), async *stream(input) {
        received.push(input);
        const db = host!.getSessionDb("nimbling-handback")!;
        const turnId = input.request.provenance!.turn_id!;
        const row = db.sqlite.prepare("SELECT actor.actor_kind FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id WHERE turn_id=?").get(turnId) as { actor_kind: string };
        let tools: ModelToolCall[] = [];
        if (row.actor_kind === "captain" && ++captainCalls === 1) tools = [{ tool_call_id: "background-worker", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Return a short result.", mode: "background" } }];
        else if (row.actor_kind === "nimbling" && !childTurn) {
            childTurn = turnId;
            tools = [{ tool_call_id: "wait-release", tool_id: "tool:shell.exec", arguments_json: { command: "while [ ! -f release-worker ]; do sleep 0.02; done; printf released", mode: "foreground" } }];
        }
        for (const toolCall of tools) yield { kind: "tool_call_completed", tool_call: toolCall };
        yield { kind: "completed", response: { status: "completed", assistant_text: tools.length ? "" : "Read the actual new input.", tool_calls: tools } };
    } };
    const config = join(fixture.root, "config.json"); writeFileSync(config, "{}");
    const skillHome = join(fixture.root, "skills"); mkdirSync(skillHome);
    const start = () => startProductHost({ binding: fixture.binding, adapter, options: { workspaceRoot: fixture.binding.owned_paths.workspace, sessionId: "nimbling-handback", host: "127.0.0.1", port: fixture.port, model: { provider_id: adapter.id, model_id: "native-test" }, globalConfigPath: config, skillUserHome: skillHome } });
    const post = async (path: string, clientCommandId: string, payload: object) => {
        const response = await fetch(`${host!.url}/sessions/nimbling-handback${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_command_id: clientCommandId, payload }) });
        const body = await response.json(); expect(response.ok, JSON.stringify(body)).toBe(true); return body;
    };
    try {
        host = await start();
        await post("/captain-turns", "normalized_captain-turn-01", { message_text: captainMessage().content, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } });
        await waitForCondition(() => Boolean(host!.getSessionDb("nimbling-handback")!.sqlite.prepare("SELECT 1 FROM turns WHERE actor_id='actor_captain' AND status='completed'").get()) && readAsyncObservation(host!.getSessionDb("nimbling-handback")!, scenario, { kind: "tool.status", source: { channel_id: "worker", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "wait-release" }, status: "running" }).available, 5000);
        await hardKillProductHost(host); host = await start();
        const db = host.getSessionDb("nimbling-handback")!;
        const owner = resolveScenarioChannelOwner(db, scenario, "worker");
        const readTurn = (ordinal: number) => db.sqlite.prepare("SELECT turn_id,status FROM turns WHERE conversation_id=? AND turn_ordinal=?").get(owner.conversation_id, ordinal) as { turn_id: string; status: string } | undefined;
        const policy = { schema_version: 1, input_sha256: triggerSourceInputDigest(scenario), captain_user_turns: [{ source_action_id: "captain-turn-01", message_entry_id: "msg-captain-user-01", conversation_channel: "captain", turn_kind: "user" }], inserted_turns: [{ source: "report_handback", handback_action: { kind: "action", source_action_id: "hand-back" }, conversation_channel: "worker", turn_ordinal: 2, turn_kind: "notification", handling: "requires_real_response" }] };
        const resolve = (ordinal: number) => {
            const request = received.find(input => input.request.provenance?.turn_id === readTurn(ordinal)?.turn_id)!;
            return resolveModelCallChannel({ scenario_input: scenario, db, request: request.request, call_context: request.call_context });
        };
        const reports = await (await fetch(`${host.url}/sessions/nimbling-handback/reopen-reports?include_resolved=true`)).json();
        expect(reports.reports).toHaveLength(1);
        await post("/reopen-reports/hand-back", "normalized_hand-back", { report_ids: [reports.reports[0].report_id], requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } });
        expect(readTurn(2)).toBeNull(); // The handback itself never restarts this Nimbling.
        await post(`/conversations/${owner.conversation_id}/agent-messages`, "report-input", { message: "Read the handed-back report before continuing." });
        await waitForCondition(() => readTurn(2)?.status === "completed", 5000);
        withTriggerSourceCompatibility(scenario, policy, () => {
            expect(resolve(2)).toMatchObject({ channel_id: "worker", channel_kind: "spawned_agent", turn_ordinal: 2, call_ordinal: 1 });
            expect(resolve(2).spawn).toBeUndefined();
        });
        withTriggerSourceCompatibility(scenario, { ...policy, inserted_turns: [{ ...policy.inserted_turns[0], handback_action: { kind: "action", source_action_id: "other-hand-back" } }] }, () => expect(() => resolve(2)).toThrow());
        withTriggerSourceCompatibility(scenario, { ...policy, inserted_turns: [{ ...policy.inserted_turns[0], conversation_channel: "captain" }] }, () => expect(() => resolve(2)).toThrow());
        await post(`/conversations/${owner.conversation_id}/agent-messages`, "ordinary-input", { message: "An ordinary input after consuming the handed-back report." });
        await waitForCondition(() => readTurn(3)?.status === "completed", 5000);
        withTriggerSourceCompatibility(scenario, policy, () => expect(() => resolve(3)).toThrow());
        expect(db.sqlite.prepare("SELECT child_turn_id FROM agent_spawns").all()).toEqual([{ child_turn_id: childTurn }]);
    } finally {
        await host?.close(); attestReplayResourceRuntimeQuiescence(fixture.binding);
        await fixture.binding.stop_observation();
        const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
        expect(cleanup).toMatchObject({ cleanup: { status: "completed", errors: [] } });
        rmSync(fixture.root, { recursive: true, force: true });
    }
}, testTime(30000));

it("binds a native rejected-create repair only after both exact durable outcomes are proven", async () => {
 const f=graphRepairBindingFixture();
 const fixture=await attemptFixture('repaired-create-binding','example-3-parallel-audit');
 const config=join(fixture.root,'config.json');writeFileSync(config,'{}');const skills=join(fixture.root,'skills');mkdirSync(skills);
 let host:ProductHost|undefined;let count=0;let proof:ReturnType<typeof captureRuntimeReferenceSources>=[];
 const captured:typeof f.entries=[];
 const prefix=parseScenarioInputDocuments(JSON.stringify(baseScenario({input_state:'authoring'})),JSON.stringify(captainMessage()));
 const adapter:ModelProviderAdapter={id:'repair-binding-native',capabilities:()=>({}),async *stream(input){
  const request=input.request;
  count++;
  if(count===2){
   const result=[...request.input].reverse().find(item=>item.tool_result?.toolCallId==='rejected-create')!.tool_result!;
   f.calls[1]!.arguments_json.base=(result.structured as {repair:{rejected_invocation_id:string}}).repair.rejected_invocation_id;
   const partial=parseScenarioInputDocuments(JSON.stringify(prefix.scenario),[captainMessage(),captured[0]].map(e=>JSON.stringify(e)).join('\n'));
   proof=captureRuntimeReferenceSources(host!.getSessionDb('repair-binding')!,partial,request);
  }
  const entry=f.entries[count]!;
  if(count<=2){captured.push(entry);for(const toolCall of (entry.captured_response as ModelResponse).tool_calls??[])yield {kind:'tool_call_completed',tool_call: toolCall};yield {kind:'completed',response:entry.captured_response as ModelResponse};}
  else yield {kind:'completed',response:{status:'completed',assistant_text:'The Graph is ready.',tool_calls:[]}};
 }};
 try{
  host=await startProductHost({binding:fixture.binding,adapter,options:{workspaceRoot:fixture.binding.owned_paths.workspace,sessionId:'repair-binding',host:'127.0.0.1',port:fixture.port,model:{provider_id:adapter.id,model_id:'native-test'},globalConfigPath:config,skillUserHome:skills}});
  const response=await fetch(`${host.url}/sessions/repair-binding/captain-turns`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({client_command_id:'normalized_captain-turn-01',payload:{conversation_id:'conversation_captain',message_text:captainMessage().content,requested_by:{actor_id:'actor_captain',conversation_id:'conversation_captain'}}})});expect(response.ok).toBe(true);
  await waitForCondition(()=>Boolean(host!.getSessionDb('repair-binding')!.sqlite.prepare("SELECT 1 FROM turns WHERE actor_id='actor_captain' AND turn_ordinal=1 AND status='completed'").get()),testTime(5000));
  const input=parseScenarioInputDocuments(JSON.stringify(f.definition),[captainMessage(),...captured].map(e=>JSON.stringify(e)).join('\n'));
  admitRuntimeReferences(input,{schema_version:1,scenario_id:input.scenario.scenario_id,bindings:proof});
  const db=host.getSessionDb('repair-binding')!;
  const graph=resolveScenarioGraphBinding(db,input,'primary');expect(graph).toMatch(/^graph_/);
  const create=resolveScenarioToolInvocation(db,input,{channel_id:'captain',turn_ordinal:1,call_ordinal:1,tool_call_id:'rejected-create'});
  const update=resolveScenarioToolInvocation(db,input,{channel_id:'captain',turn_ordinal:1,call_ordinal:2,tool_call_id:'repair-create'});
  const {graphIdFromRejectedCreateRepair}=await import('../../../tooling/replay/engine/graphBindingSource');
  expect(graphIdFromRejectedCreateRepair(create,update)).toBe(graph);
  // Unit-level counterexamples copy actual observations; no database rows/events are forged.
  for(const fault of ['create succeeded','create produced version','update failed','non-first version','wrong base','wrong predecessor','different turn','different actor','different conversation','consecutive repair chain']){
   const c=structuredClone(create),u=structuredClone(update);
   if(fault==='create succeeded'){c.outcome='success';(c.result_json as any).ok=true;}
   if(fault==='create produced version')(c.result_json as any).structured.graph_id='unexpected-graph';
   if(fault==='update failed'){u.outcome='error';(u.result_json as any).ok=false;}
   if(fault==='non-first version')(u.result_json as any).structured.revision_ordinal=2;
   if(fault==='wrong base')(u.input_json as any).base='different-invocation';
   if(fault==='wrong predecessor')c.tool_id='tool:file.read';
   if(fault==='different turn')u.turn_id='different-turn';
   if(fault==='different actor')u.actor_id='different-actor';
   if(fault==='different conversation')u.conversation_id='different-conversation';
   if(fault==='consecutive repair chain'){
    c.tool_id='tool:graph.update';
    expect(()=>graphIdFromRejectedCreateRepair(c,u),fault).toThrowError('Graph binding supports only a rejected create followed immediately by one successful repair creating revision 1. Consecutive repair chains (rejected create -> rejected update -> successful update) are not supported.');
   }else expect(()=>graphIdFromRejectedCreateRepair(c,u),fault).toThrow();
  }
 }finally{await host?.close();attestReplayResourceRuntimeQuiescence(fixture.binding);await fixture.binding.stop_observation();await fixture.scope.finalize('succeeded',claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));rmSync(fixture.root,{recursive:true,force:true});}
},testTime(20000));

it("registers an async Captain Graph, proves publication without a confirmation POST, and runs that exact version", async () => {
    const raw = graphActionScenario();
    const scenario = parseScenarioInputDocuments(JSON.stringify({ ...raw.scenario, actions: raw.scenario.actions.map(action => action.kind === "captain.prompt.submit" ? { ...action, wait_for: { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 1, status: "completed" } } : action) }), raw.conversation.map(entry => JSON.stringify(entry)).join("\n"));
    const fixture = await attemptFixture("async-captain-published-run", scenario.scenario.scenario_id);
    let host: ProductHost | undefined, calls = 0;
    const create = scenario.model_responses[0]!.response.tool_calls![0]!;
    const adapter: ModelProviderAdapter = { id: "native-async-published-run", capabilities: () => ({}), async *stream(input) {
        calls++;
        let tools: ModelToolCall[] = [];
        if (calls === 1) tools = [create];
        else if (calls === 2) {
            const created = input.request.input.find(item => item.tool_result?.toolCallId === create.tool_call_id)!.tool_result!.structured as Record<string, string>;
            tools = [{ tool_call_id: "publish-and-run", tool_id: "tool:graph.run", arguments_json: { graph_id: created.graph_id, graph_preview_id: created.graph_preview_id, preview_hash: created.preview_hash, mode: "foreground" } }];
        }
        for (const toolCall of tools) yield { kind: "tool_call_completed", tool_call: toolCall };
        yield { kind: "completed", response: { status: "completed", assistant_text: tools.length ? "" : "The Graph has been published and run.", tool_calls: tools } };
    } };
    const config = join(fixture.root, "config.json"); writeFileSync(config, "{}");
    const skills = join(fixture.root, "skills"); mkdirSync(skills);
    const confirmations: unknown[] = [];
    try {
        host = await startProductHost({ binding: fixture.binding, adapter, options: { workspaceRoot: fixture.binding.owned_paths.workspace, sessionId: "async-published", host: "127.0.0.1", port: fixture.port, model: { provider_id: adapter.id, model_id: "native-test" }, globalConfigPath: config, skillUserHome: skills } });
        const request = async (request: Parameters<Parameters<typeof executeScenarioActions>[0]["request"]>[0]) => {
            // The setup already created this native Session; all Graph/Turn actions use real HTTP.
            if (request.path === "/sessions") return { status: "completed", result_ref: { session_id: "async-published" } };
            const response = await fetch(`${host!.url}${request.path}`, { method: request.method, signal: request.signal, headers: { "Content-Type": "application/json" }, ...(request.body ? { body: JSON.stringify(request.body) } : {}) });
            const body = await response.json(); expect(response.ok, JSON.stringify(body)).toBe(true);
            if (request.path.endsWith("/graph-previews/confirm")) confirmations.push(body);
            return body;
        };
        const db = host.getSessionDb("async-published")!;
		const captainAction = scenario.actions.find(action => action.kind === "captain.prompt.submit")!;
        const result = await executeScenarioActions({ scenario_input: scenario, request,
            resolve_graph_binding: binding => resolveScenarioGraphBinding(db, scenario, binding),
            resolve_captain_graph_preview: (action, signal) => resolveAsyncCaptainGraphPreview({ db, scenario_input: scenario, action, request: value => request({ ...value, signal }) }),
            observe_runtime: async wait => readAsyncObservation(db, scenario, wait),
        });
        expect(confirmations).toEqual([]);
        const runs = db.sqlite.prepare("SELECT graph_snapshot_id FROM flow_runs").all();
        expect(runs).toEqual([{ graph_snapshot_id: result.graphs[0]!.graph_version_id }, { graph_snapshot_id: result.graphs[0]!.graph_version_id }]);
        expect(calls).toBe(3);
		// Unit-level DTO variants of this real completed Turn; no native DB state/events are changed.
		// The resolver still sees completed in storage, so settled must come from this one public read.
		for (const status of ["queued", "running", "pausing", "waiting_input", "waiting_agent", "waiting_tool", "paused", "completed", "failed", "cancelled", "interrupted"] as const) {
			let reads = 0;
			const observation = await resolveAsyncCaptainGraphPreview({ db, scenario_input: scenario, action: captainAction, request: async value => {
				reads++;
				const page = await request(value) as { turn: Record<string, unknown> };
				return { ...page, turn_status: status, turn: { ...page.turn, status } };
			} });
			expect(reads).toBe(1);
			expect(observation).toEqual({ result_ref: { kind: "graph_preview", session_id: "async-published", graph_id: result.graphs[0]!.graph_id, graph_preview_id: result.graphs[0]!.graph_preview_id }, settled: ["completed", "failed", "cancelled", "interrupted"].includes(status) });
		}
    } finally {
        await host?.close(); attestReplayResourceRuntimeQuiescence(fixture.binding);
        await fixture.binding.stop_observation();
        const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
        expect(cleanup).toMatchObject({ cleanup: { status: "completed", errors: [] } });
        rmSync(fixture.root, { recursive: true, force: true });
    }
}, testTime(30000));


it.each(["captain", "teammate"] as const)("exports the %s parent gap after its recorded background child yields before claim", async parentKind => {
    const {scenario, parent} = backgroundParentGapScenario(parentKind);
    const fixture = await attemptFixture(`parent-gap-${parentKind}`, scenario.scenario.scenario_id);
    let captainActor: string | undefined, parentActor: string | undefined;
    const actors = new Map<string, string>();
    let releaseChild!: () => void;
    const childGate = new Promise<void>(resolve => { releaseChild = resolve; });
    let childReached = false, gapReached = false;
    try {
        const result = await withTriggerSourceCompatibility(scenario, {
            schema_version: 1, input_sha256: triggerSourceInputDigest(scenario),
            captain_user_turns: [{source_action_id: "captain-turn-01", message_entry_id: "msg-captain-user-01", conversation_channel: "captain", turn_kind: "user"}],
            conversation_turns: parentKind === "teammate" ? [{source_action_id: "start-editor", conversation_channel: "editor", turn_ordinal: 1}] : [],
            inserted_turns: [],
        }, () => executeReplayAttempt({ mode: "authoring", run_id: fixture.runId, scenario_input: scenario,
            artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
            test_hooks: {
                on_model_request({model_call_id: modelCallId, request}) {
                    const actor = request.provenance.actor_id!;
                    captainActor ??= actor;
                    if (parentKind === "captain") parentActor = captainActor;
                    else if (actor !== captainActor) parentActor ??= actor;
                    actors.set(modelCallId, actor);
                },
                async before_response_claim({model_call_id: modelCallId}) {
                    const actor = actors.get(modelCallId);
                    if (actor !== captainActor && actor !== parentActor) { childReached = true; await childGate; }
                },
                before_authoring_wait_record() {
                    gapReached = true;
                    // The provider records the gap in this microtask turn before releasing the child.
                    setImmediate(releaseChild);
                },
            },
        }));
        expect(JSON.parse(readFileSync(join(fixture.artifacts, "authoring-waiting-response.json"), "utf8")))
            .toMatchObject({coordinate: {channel_id: parent, turn_ordinal: 1, call_ordinal: 2}});
        const consumption = JSON.parse(readFileSync(join(fixture.artifacts, "recording-consumption.json"), "utf8"));
        expect(consumption.responses.find((row: {entry_id: string}) => row.entry_id === "recorded-worker-1")).toMatchObject({state: "available"});
        expect({childReached, gapReached}).toEqual({childReached: true, gapReached: true});
        expect(result, JSON.stringify({status: result.status, code: "failure_code" in result ? result.failure_code : null,
            failed: result.causal_report.links.filter(link => link.status === "failed")})).toMatchObject({
            status: "authoring_waiting_response", waiting: {coordinate: {channel_id: parent, turn_ordinal: 1, call_ordinal: 2}},
        });
    } finally {
        releaseChild();
        await fixture.binding.stop_observation();
        const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
        expect(cleanup).toMatchObject({cleanup: {status: "completed", errors: []}});
        rmSync(fixture.root, {recursive: true, force: true});
    }
}, testTime(30000));

function backgroundParentGapScenario(parentKind: "captain" | "teammate") {
    const original = backgroundAgentScenario(parentKind, "child_cut");
    const parentAction = parentKind === "captain" ? "captain-turn-01" : "start-editor";
    const scenario = parseScenarioInputDocuments(JSON.stringify({ ...original.scenario.scenario,
        actions: original.scenario.scenario.actions.map(action => action.action_id === parentAction ? { ...action,
            wait_for: { kind: "conversation.turn.status", channel_id: original.parent, turn_ordinal: 1, status: "completed" },
        } : action),
    }), [...original.scenario.conversation, { kind: "model_response", role: "assistant", entry_id: "recorded-worker-1",
        channel_id: "worker", turn_ordinal: 1, call_ordinal: 1, content: "Recorded worker result.", tool_calls: [],
    }].map(entry => JSON.stringify(entry)).join("\n"));
    return {scenario, parent: original.parent};
}


it("waits for an already-claimed background child before exporting a Teammate parent gap", async () => {
    const {scenario} = backgroundParentGapScenario("teammate");
    const fixture = await attemptFixture("parent-gap-live-child", scenario.scenario.scenario_id);
    let captainActor: string | undefined, parentActor: string | undefined;
    const actors = new Map<string, string>();
    const counts = new Map<string, number>();
    let childClaimed = false, gapReached = false, closing = false;
    // Stop at the tested boundary, before unrelated notification/export validation.
    const closeBoundary = new Error("Observed the settled background-work boundary.");
    let releaseChild!: () => void;
    const childGate = new Promise<void>(resolve => { releaseChild = resolve; });
    let releaseParent!: () => void;
    const parentGate = new Promise<void>(resolve => { releaseParent = resolve; });
    const executing = executeReplayAttempt({mode: "authoring", run_id: fixture.runId, scenario_input: scenario,
        artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
        test_hooks: {
            on_model_request({model_call_id: modelCallId, request}) {
                const actor = request.provenance.actor_id!;
                captainActor ??= actor;
                if (actor !== captainActor) parentActor ??= actor;
                actors.set(modelCallId, actor);
                counts.set(actor, (counts.get(actor) ?? 0) + 1);
            },
            async before_response_claim({model_call_id: modelCallId}) {
                const actor = actors.get(modelCallId)!;
                if (actor === parentActor && counts.get(actor) === 2) await parentGate;
            },
            async before_replay_response_delivery({model_call_id: modelCallId}) {
                const actor = actors.get(modelCallId);
                if (actor !== captainActor && actor !== parentActor) {
                    childClaimed = true;
                    releaseParent();
                    await childGate;
                }
            },
            before_authoring_wait_record() { setImmediate(() => { gapReached = true; }); },
            before_product_close() { closing = true; throw closeBoundary; },
        },
    });
    void executing.catch(() => undefined);
    try {
        await waitForCondition(() => childClaimed && gapReached, testTime(5000));
        // A short negative observation: this is not a limit for completing the task.
        await new Promise(resolve => setTimeout(resolve, 25));
        expect(closing).toBe(false);
        expect(existsSync(join(fixture.artifacts, "authoring-waiting-response.json"))).toBe(false);
        releaseChild();
        await expect(executing).rejects.toBe(closeBoundary);
        expect(closing).toBe(true);
        const ledgerDb = new Database(join(fixture.artifacts, "replay-ledger.sqlite"), {readonly: true});
        try {
            expect(ledgerDb.query("SELECT state FROM replay_response_entries WHERE entry_id='recorded-worker-1'").get())
                .toEqual({state: "completed"});
        } finally { ledgerDb.close(); }
    } finally {
        releaseChild(); releaseParent();
        await executing.catch(() => undefined);
        await fixture.binding.stop_observation();
        const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
        expect(cleanup).toMatchObject({cleanup: {status: "completed", errors: []}});
        rmSync(fixture.root, {recursive: true, force: true});
    }
}, testTime(30000));

it("exports a Teammate gap after joining a child tool beyond the interrupted action deadline", async () => {
    const original = backgroundParentGapScenario("teammate").scenario;
    const actionTimeout = testTime(3000);
    const scenario = parseScenarioInputDocuments(JSON.stringify({...original.scenario,
        actions: original.scenario.actions.map(action => action.action_id === "start-editor" ? {...action, timeout_ms: actionTimeout} : action),
    }), original.conversation.map(entry => entry.entry_id === "recorded-worker-1" ? {...entry, content: null,
        tool_calls: [{tool_call_id: "child-work", tool_id: "tool:shell.exec", arguments_json: {
            command: "touch child-running; while [ ! -f release-child ]; do sleep 0.02; done; printf released", mode: "foreground",
        }}],
    } : entry).map(entry => JSON.stringify(entry)).join("\n"));
    const fixture = await attemptFixture("parent-gap-long-tool", scenario.scenario.scenario_id);
    const running = join(fixture.binding.owned_paths.workspace, "child-running");
    const release = join(fixture.binding.owned_paths.workspace, "release-child");
    let captainActor: string | undefined, parentActor: string | undefined;
    const actors = new Map<string, string>(), counts = new Map<string, number>();
    let gapReached = false, closing = false, timeouts = 0, actionStarted = 0;
    const executing = executeReplayAttempt({mode: "authoring", run_id: fixture.runId, scenario_input: scenario,
        artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
        test_hooks: {
            before_action_boundary(action) { if (action.action_id === "start-editor") actionStarted = Date.now(); },
            on_model_request({model_call_id: modelCallId, request}) {
                const actor = request.provenance.actor_id!;
                captainActor ??= actor;
                if (actor !== captainActor) parentActor ??= actor;
                actors.set(modelCallId, actor);
                counts.set(actor, (counts.get(actor) ?? 0) + 1);
            },
            async before_response_claim({model_call_id: modelCallId}) {
                const actor = actors.get(modelCallId)!;
                if (actor === parentActor && counts.get(actor) === 2)
                    await waitForCondition(() => existsSync(running), testTime(5000));
            },
            before_authoring_wait_record() { setImmediate(() => { gapReached = true; }); },
            on_authoring_timeout_candidate() { timeouts += 1; },
            before_product_close() { closing = true; },
        },
    });
    void executing.catch(() => undefined);
    try {
        await waitForCondition(() => gapReached && existsSync(running), testTime(5000));
        // The product action deadline and this elapsed assertion scale together.
        await waitForCondition(() => Date.now() > actionStarted + actionTimeout + 100, testTime(5000));
        expect(timeouts).toBe(0);
        expect(closing).toBe(false);
        expect(existsSync(join(fixture.artifacts, "authoring-model-request.json"))).toBe(false);
        writeFileSync(release, "release");
        const result = await executing;
        expect(result, JSON.stringify({status: result.status, code: "failure_code" in result ? result.failure_code : null,
            failed: result.causal_report.links.filter(link => link.status === "failed")})).toMatchObject({
            status: "authoring_waiting_response", waiting: {coordinate: {channel_id: "editor", turn_ordinal: 1, call_ordinal: 2}},
        });
        expect(closing).toBe(true);
        expect(result.causal_report.links.find(link => link.link_id === "followup:recorded-worker-1:child-work"))
            .toMatchObject({status: "inapplicable", failure_code: null});
    } finally {
        writeFileSync(release, "release");
        await executing.catch(() => undefined);
        await fixture.binding.stop_observation();
        const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
        expect(cleanup).toMatchObject({cleanup: {status: "completed", errors: []}});
        rmSync(fixture.root, {recursive: true, force: true});
    }
}, testTime(30000));

// Real native facts, with bounded subprocesses for positive and adversarial source policies.
describe("notification source chains", () => {
 it("resolves a command launched by a notice turn without revisiting that notice through a future rule", async () => {
  const shell = (name: string): ModelToolCall => ({ tool_call_id: `chain-${name}`, tool_id: "tool:shell.exec", arguments_json: {
   command: nodeCommand(`const fs=require('fs');const timer=setInterval(()=>{if(fs.existsSync('release-${name}')){clearInterval(timer);console.log('${name} finished')}},10)`), mode: "background",
  } });
  const calls: ModelToolCall[][] = [[shell("a")], [], [shell("b")], [], [shell("c")], [], []];
  const replies = calls.map((toolCalls, index) => ({ kind: "model_response", role: "assistant", entry_id: `chain-reply-${index + 1}`, channel_id: "captain", turn_ordinal: Math.floor(index / 2) + 1, call_ordinal: index % 2 + 1, content: toolCalls.length ? null : "Done.", tool_calls: toolCalls }));
  // Keep the same recorded prefix in both checks; only the future policy rule differs.
  const scenario = scenarioInput("strict_ready", replies.slice(0, 4));
  const fixture = await attemptFixture("notice-chain-114", "example-3-parallel-audit");
  const config = join(fixture.root, "global-config.json"); writeFileSync(config, "{}");
  const skills = join(fixture.root, "skills"); mkdirSync(skills);
  let count = 0;
  const adapter: ModelProviderAdapter = { id: "notice-chain-114", capabilities: () => ({}), async *stream() {
   const toolCalls = calls[count++] ?? [];
   for (const toolCall of toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
   yield { kind: "completed", response: { status: "completed", assistant_text: toolCalls.length ? undefined : "Done.", tool_calls: toolCalls } };
  } };
  let host: ProductHost | undefined;
  const nativePath = join(fixture.root, "native-notice-chain.sqlite");
  let turnId = "", lastTurnId = "";
  try {
   host = await startProductHost({ binding: fixture.binding, adapter, options: {
    workspaceRoot: fixture.binding.owned_paths.workspace, sessionId: "notice-chain-114", host: "127.0.0.1", port: fixture.port,
    model: { provider_id: adapter.id, model_id: "native-test" }, globalConfigPath: config, skillUserHome: skills,
   } });
   const response = await fetch(`${host.url}/sessions/notice-chain-114/captain-turns`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_command_id: "normalized_captain-prompt-01", payload: { message_text: "Build a no-provider normalized graph.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } }) });
   expect(response.ok, await response.clone().text()).toBe(true);
   for (const [ordinal, name] of [[1, "a"], [2, "b"], [3, "c"]] as const) {
    await waitForCondition(() => Boolean(host!.getSessionDb("notice-chain-114")?.sqlite.prepare("SELECT 1 FROM turns WHERE turn_ordinal=? AND status='completed'").get(ordinal)), 10_000);
    writeFileSync(join(fixture.binding.owned_paths.workspace, `release-${name}`), "release\n");
   }
   await waitForCondition(() => Boolean(host!.getSessionDb("notice-chain-114")?.sqlite.prepare("SELECT 1 FROM turns WHERE turn_ordinal=4 AND status='completed'").get()), 10_000);
   await host.replayLifecycle!.waitForBackgroundWork();
   const db = host.getSessionDb("notice-chain-114")!;
   expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries").get()).toEqual({ n: 3 });
   turnId = (db.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_ordinal=2").get() as { turn_id: string }).turn_id;
   lastTurnId = (db.sqlite.prepare("SELECT turn_id FROM turns WHERE turn_ordinal=4").get() as { turn_id: string }).turn_id;
   const snapshot = new Database(db.session.db_path, { readonly: true });
   try { snapshot.prepare("VACUUM INTO ?").run(nativePath); } finally { snapshot.close(); }
   const identity = productHostIdentity(host);
   console.log("notice-chain-114 native fixture", JSON.stringify({ root: fixture.root, identity, port: fixture.port, model_calls: count, turns: 4, deliveries: 3, turnId }));
   await host.close(); host = undefined;
   await fixture.binding.stop_observation();
   await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));

   const policy = {
    schema_version: 1, input_sha256: triggerSourceInputDigest(scenario),
    captain_user_turns: [{ source_action_id: "captain-prompt-01", message_entry_id: "message-captain-1", conversation_channel: "captain", turn_kind: "user" }],
    inserted_turns: [
     { source: "runtime_notices", sources: [{ channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "chain-a" }], conversation_channel: "captain", turn_kind: "notification", handling: "requires_real_response", turn_ordinal: 2 },
     { source: "runtime_notices", sources: [{ channel_id: "captain", turn_ordinal: 2, call_ordinal: 1, tool_call_id: "chain-b" }], conversation_channel: "captain", turn_kind: "notification", handling: "requires_real_response", turn_ordinal: 3 },
     { source: "runtime_notices", sources: [{ channel_id: "captain", turn_ordinal: 3, call_ordinal: 1, tool_call_id: "chain-c" }], conversation_channel: "captain", turn_kind: "notification", handling: "requires_real_response", turn_ordinal: 4 },
    ],
   };
   const dataPath = join(fixture.root, "resolution.json");
   writeFileSync(dataPath, JSON.stringify({ scenario, fullScenario: scenarioInput("strict_ready", replies.slice(0, 6)), policy, nativePath, turnId, lastTurnId }));
   const { spawn, execFileSync } = await import("node:child_process");
   const program = `
    import { readFileSync } from 'node:fs';
    import { Database } from 'bun:sqlite';
    import { withTriggerSourceCompatibility, triggerCaptainTurnCoordinate, triggerSourceInputDigest } from ${JSON.stringify(join(process.cwd(), "src/test/tooling/replay/engine/triggerSourceCompat.ts"))};
    import { parseScenarioInputDocuments } from ${JSON.stringify(join(process.cwd(), "src/test/tooling/replay/engine/scenarioInput.ts"))};
    const value=JSON.parse(readFileSync(process.argv[1],'utf8'));
    const mode=process.argv[2];
    const rejection=mode==='cycle'?'TRIGGER_SOURCE_CYCLE':['deep','budget'].includes(mode)?'TRIGGER_SOURCE_LIMIT_EXCEEDED':null;
    if(mode==='control') value.policy.inserted_turns=value.policy.inserted_turns.slice(0,1);
    if(mode==='chain') value.policy.inserted_turns=value.policy.inserted_turns.slice(0,2);
    if(mode==='three') {value.scenario=value.fullScenario;value.turnId=value.lastTurnId}
    if(mode==='cycle') {
     value.policy.inserted_turns=value.policy.inserted_turns.slice(0,2);
     value.policy.inserted_turns[0].sources=[{channel_id:'captain',turn_ordinal:3,call_ordinal:1,tool_call_id:'chain-c'}];
    }
    if(mode==='deep'||mode==='budget') {
     const template=value.policy.inserted_turns[0];
     value.policy.inserted_turns=Array.from({length:mode==='deep'?66:4097},(_,i)=>({...template,turn_ordinal:i+2,sources:[{channel_id:'captain',turn_ordinal:mode==='deep'?i+1:1,call_ordinal:1,tool_call_id:mode==='deep'&&i===0?'chain-a':'source-'+i}]}));
    }
    value.scenario=parseScenarioInputDocuments(JSON.stringify(value.scenario.scenario),value.scenario.conversation.map(entry=>JSON.stringify(entry)).join(String.fromCharCode(10)));
    value.policy.input_sha256=triggerSourceInputDigest(value.scenario);
    const sqlite=new Database(value.nativePath,{readonly:true});
    const prepare=sqlite.prepare.bind(sqlite);let queries=0;
    sqlite.prepare=(...args)=>{queries++;if([64,128,256].includes(queries)) console.log(JSON.stringify({event:'queries',queries,stack:new Error().stack}));return prepare(...args)};
    console.log(JSON.stringify({event:'ready',pid:process.pid,input_sha256:value.policy.input_sha256,rules:value.policy.inserted_turns.length}));
    const started=performance.now(),rssBefore=process.memoryUsage().rss;
    try {
     const result=withTriggerSourceCompatibility(value.scenario,value.policy,()=>triggerCaptainTurnCoordinate({sqlite},value.scenario,value.turnId,()=>{throw new Error('No Graph')}));
     console.log(JSON.stringify({event:'resolved',result,queries,elapsedMs:performance.now()-started,rssBefore,rssAfter:process.memoryUsage().rss}));
     if(rejection) process.exitCode=2;
    } catch(error) {
     console.log(JSON.stringify({event:'rejected',code:error.code,message:error.message,queries,elapsedMs:performance.now()-started,rssBefore,rssAfter:process.memoryUsage().rss}));
     if(error.code!==rejection) process.exitCode=3;
    } finally {sqlite.close()}
   `;
   for (const mode of ["control", "chain", "three", "cycle", "deep", "budget"] as const) {
    let output = "", error = "", timeout = false, maxRssKiB = 0;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(process.execPath, ["-e", program, dataPath, mode], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", data => {
     output += String(data);
     if (!deadline && output.includes('"event":"ready"')) {
      // A fixed safety observation of synchronous resolver work, not a relaxed test timeout.
      deadline = setTimeout(() => { timeout = true; child.kill("SIGKILL"); }, 1000);
     }
    });
    child.stderr.on("data", data => { error += String(data); });
    const memory = setInterval(() => {
     if (!child.pid) return;
     try {
      const rss = Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(child.pid)], { encoding: "utf8" }).trim());
      maxRssKiB = Math.max(maxRssKiB, rss);
      if (rss > 512 * 1024) { timeout = true; child.kill("SIGKILL"); }
     } catch { /* Child may have exited between observation and ps. */ }
    }, 50);
    const outcome = await new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
     child.once("error", reject);
     child.once("exit", (code, signal) => resolve({ code, signal }));
    }).finally(() => { clearInterval(memory); if (deadline) clearTimeout(deadline); });
    console.log("notice-chain-114 bounded result", JSON.stringify({ mode, pid: child.pid, ...outcome, timeout, maxRssKiB, output, error }));
    expect.soft({ ...outcome, timeout }, `bounded ${mode} resolver: ${output}\n${error}`).toEqual({ code: 0, signal: null, timeout: false });
    if (["cycle", "deep", "budget"].includes(mode)) {
     const code = mode === "cycle" ? "TRIGGER_SOURCE_CYCLE" : "TRIGGER_SOURCE_LIMIT_EXCEEDED";
     expect.soft(output).toContain(`"event":"rejected","code":"${code}"`);
    } else {
     expect.soft(output).toContain(`"event":"resolved","result":${mode === "three" ? 4 : 2}`);
    }
   }
  } finally {
   if (existsSync(fixture.binding.owned_paths.workspace)) {
    writeFileSync(join(fixture.binding.owned_paths.workspace, "release-a"), "release\n");
    writeFileSync(join(fixture.binding.owned_paths.workspace, "release-b"), "release\n");
    writeFileSync(join(fixture.binding.owned_paths.workspace, "release-c"), "release\n");
   }
   if (host) {
    await host.close();
    await fixture.binding.stop_observation();
    await fixture.scope.finalize("failed", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
   }
   rmSync(fixture.root, { recursive: true, force: true });
  }
 });
});

it.each(["captain", "editor"])("shared queued Guide retains the exact native %s Turn and InputItem", async channel => {
	const reply = (channelId: string, callOrdinal: number, toolCalls: ModelToolCall[] = []) => ({ kind: "model_response", role: "assistant", entry_id: `guide-${channelId}-${callOrdinal}`, channel_id: channelId, turn_ordinal: 1, call_ordinal: callOrdinal, content: toolCalls.length ? null : "Finished with guidance.", tool_calls: toolCalls });
	const hold = { tool_call_id: "hold-guide", tool_id: "tool:shell.exec", arguments_json: { command: "while [ ! -f release-guide ]; do sleep 0.02; done; printf released", mode: "foreground", timeout_ms: testTime(10000) } };
	const wait = { kind: "tool.status", source: { channel_id: channel, turn_ordinal: 1, call_ordinal: 1, tool_call_id: "hold-guide" }, status: "running" };
	const teammate = channel === "editor";
	const captainAction = captainPromptAction(); if (!teammate) captainAction.wait_for = wait;
	const guide = { action_id: "shared-guide", kind: "conversation.message.submit", message_entry_id: "shared-guide", target: { ref: { type: "turn", scope: "for_channel", channel_id: channel, turn_ordinal: 1 } }, payload: { mode: "guide" }, wait_for: { kind: "conversation.turn.status", channel_id: channel, turn_ordinal: 1, status: "completed" }, timeout_ms: testTime(10000) };
	const scenario = parseScenarioInputDocuments(JSON.stringify(baseScenario({ input_state: "strict_ready", acceptance: { required_causal_links: ["response_to_model_call"] },
		actors: [{ actor_key: "captain", expected_kind: "captain" }, ...(teammate ? [{ actor_key: "editor", expected_kind: "teammate", teammate_id: "editor" }] : [])],
		channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }, ...(teammate ? [{ channel_id: "editor", kind: "teammate_direct", actor_key: "editor", expected_actor_kind: "teammate", expected_teammate_id: "editor", created_by: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "create-editor" } }] : [])],
		actions: [sessionCreateAction(), captainAction, ...(teammate ? [{ action_id: "start-editor", kind: "conversation.message.submit", message_entry_id: "start-editor", target: { ref: { type: "conversation", scope: "for_channel", channel_id: "editor" } }, payload: { mode: "queue" }, wait_for: wait, timeout_ms: testTime(10000) }] : []), guide],
	})), [captainMessage(), ...(teammate ? [reply("captain", 1, [{ tool_call_id: "create-editor", tool_id: "tool:teammate.create", arguments_json: { id: "editor", name: "Editor", description: "Accept guidance", prompt: "Follow guidance." } }]), reply("captain", 2), { entry_id: "start-editor", channel_id: "editor", turn_ordinal: 1, kind: "message", role: "user", content: "Wait for guidance." }] : []),
		reply(channel, 1, [hold]), { entry_id: "shared-guide", channel_id: channel, turn_ordinal: 1, kind: "message", role: "user", message_mode: "guide", content: "  Use only the first five.\n" }, reply(channel, 2),
	].map(entry => JSON.stringify(entry)).join("\n"));
	const fixture = await attemptFixture(`shared-guide-${channel}`, scenario.scenario.scenario_id);
	try {
		const result = await executeReplayAttempt({ mode: "strict", run_id: fixture.runId, scenario_input: scenario, artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
			test_hooks: { async execute_action_command(command) {
				const result = await command.execute(command.request);
				if (command.action.action_id === "shared-guide" && command.request.path.endsWith("/queue/guide")) writeFileSync(join(fixture.scope.ownedPaths.workspace, "release-guide"), "release");
				return result;
			} },
		});
		expect(result, JSON.stringify(result)).toMatchObject({ status: "completed" });
		const db = new Database(join(fixture.artifacts, "product-db", "session_normalized_session-create-01.sqlite"), { readonly: true });
		try {
			const rows = db.prepare("SELECT command_id,command_type,status,input_item_id,target_turn_id FROM commands WHERE client_command_id IN (?,?) ORDER BY created_at").all("normalized-guide-enqueue:shared-guide", "normalized_shared-guide") as { command_id: string; command_type: string; status: string; input_item_id: string; target_turn_id: string }[];
			expect(rows).toHaveLength(2); expect(rows[0]!.status).toBe("cancelled"); expect(rows[1]!.command_type).toBe("turn.steer");
			expect(rows[1]!.input_item_id).toBe(rows[0]!.input_item_id);
			const turns = db.prepare("SELECT turn_id FROM turns WHERE conversation_id=(SELECT target_conversation_id FROM commands WHERE client_command_id=?)").all("normalized_shared-guide");
			expect(turns).toHaveLength(1); expect(turns[0]).toEqual({ turn_id: rows[1]!.target_turn_id });
			expect(db.prepare("SELECT count(*) AS n FROM events WHERE subject_id=? AND event_type='steer.applied'").get(rows[1]!.command_id)).toEqual({ n: 1 });
		} finally { db.close(); }
	} finally { await fixture.binding.stop_observation(); await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding)); rmSync(fixture.root, { recursive: true, force: true }); }
}, testTime(30000));
