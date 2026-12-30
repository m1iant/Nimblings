import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	startNimblingsServer,
	type StartedNimblingsServer,
} from "../../../../../server";
import { currentModelSelection } from "../../../../../server/settings/modelSelection";
import { createSettingsRuntimeGate } from "../../../../../server/settings/settingsRuntime";
import type { SettingsReadDTO } from "../../../../../server/settings/settingsContracts";
import {
	type AdapterStreamInput,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	closeSessionDb,
	openSessionDb,
	readFlowRun,
} from "../../../../../storage";
import type { ShellProcessSupervisor } from "../../../../../tools";
import { createGraphFixtureBuilder } from "../../../../support";
import { persistCompiledGraph } from "../../../../support/harnesses/flowHarness";

const fixtures: string[] = [];
const hosts: StartedNimblingsServer[] = [];
afterEach(async () => {
	for (const host of hosts.splice(0)) {
		await host.close();
		await expect(
			fetch(`${host.url}/settings`, { signal: AbortSignal.timeout(500) }),
		).rejects.toThrow();
		console.info(
			`SETTINGS-INHERIT-APPLY-001 closed pid=${process.pid} url=${host.url}`,
		);
	}
	for (const root of fixtures.splice(0)) {
		rmSync(root, { recursive: true, force: true });
		expect(existsSync(root)).toBe(false);
		console.info(`SETTINGS-INHERIT-APPLY-001 removed ${root}`);
	}
});
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
class CapturingAdapter extends FakeProviderAdapter {
	requests: ModelRequest[] = [];
	before?: () => Promise<void>;
	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		await this.before?.();
		yield* super.stream(input);
	}
}
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-settings-apply-"));
	fixtures.push(root);
	const globalDir = join(root, "global");
	const input = {
		workspaceRoot: join(root, "workspace"),
		skillUserHome: join(root, "home"),
		globalConfigPath: join(globalDir, "config.json"),
		port: 0,
		liveProviderCalls: false,
	};
	mkdirSync(input.workspaceRoot, { recursive: true });
	mkdirSync(globalDir, { recursive: true });
	writeFileSync(input.globalConfigPath, "{}");
	return { ...input, root };
}
async function start(input: Parameters<typeof startNimblingsServer>[0]) {
	const host = await startNimblingsServer(input);
	hosts.push(host);
	console.info(
		`SETTINGS-INHERIT-APPLY-001 opened pid=${process.pid} url=${host.url} workspace=${host.workspaceRoot}`,
	);
	return host;
}
async function read(host: StartedNimblingsServer) {
	return (await (
		await fetch(`${host.url}/settings`)
	).json()) as SettingsReadDTO;
}
async function save(host: StartedNimblingsServer, changes: unknown[]) {
	const settings = await read(host);
	const response = await fetch(`${host.url}/settings/project`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			revision: settings.scopes.project.revision,
			changes,
		}),
	});
	expect(response.status).toBe(200);
	return (await response.json()) as SettingsReadDTO;
}
function apply(host: StartedNimblingsServer, settings: SettingsReadDTO) {
	return fetch(`${host.url}/settings/apply`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			revisions: {
				global: settings.scopes.global.revision,
				project: settings.scopes.project.revision,
			},
		}),
	});
}
async function captainMessage(host: StartedNimblingsServer, key: string) {
	const result = await postCaptainUserMessageRoute(
		host.context,
		{ sessionId: host.sessionId },
		{
			client_command_id: key,
			payload: {
				message_text: "Say hello.",
				conversation_id: "conversation_captain",
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
				},
			},
		},
	);
	expect(result.body.status).toBe("completed");
}

describe("saved settings runtime application", () => {
	it("rebuilds actual Captain/Agent/Flow selections, tools, skill catalog and limits on the same DB/listener; survives restart", async () => {
		const f = fixture();
		const skill = join(f.workspaceRoot, ".nimblings/skills/apply-guide/SKILL.md");
		mkdirSync(dirname(skill), { recursive: true });
		writeFileSync(
			skill,
			"---\nname: apply-guide\ndescription: Apply fixture guide.\n---\nUse the fixture guide.",
		);
		const adapter = new CapturingAdapter({ id: "openai" });
		const host = await start({ ...f, modelAdapters: [adapter] });
		const original = host.context;
		const db = host.db;
		const url = host.url;
		expect(
			JSON.stringify(original.readCurrentSkillCatalogSnapshot?.()),
		).toContain("apply-guide");
		await captainMessage(host, "before_apply");
		const revisions = original.graphRevisionService;
		if (!revisions) throw new Error("Graph revision service is missing");
		const actor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };
		const requester = { kind: "captain_tool" as const, captain_conversation_id: "conversation_captain", captain_turn_id: "settings_fixture", tool_invocation_id: "settings_create" };
		const first = await revisions.create({
			revision: { name: "Before Apply", execution_profile: { rerun: "safe", recovery: "resume", reason: "No external effects" },
				draft_graph: createGraphFixtureBuilder().start("start").end("end").edge("end", "start", "end").build() },
			actor, requester, coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
		});
		const latest = await revisions.update({ graph_id: first.graph.graph_id, base_preview_id: first.preview.graph_preview_id, base_preview_hash: first.preview.preview_hash,
			revision: { name: "Latest draft before Apply", execution_profile: first.preview.execution_profile, draft_graph: first.preview.draft_graph },
			actor, requester: { ...requester, tool_invocation_id: "settings_update" },
		});
		const assertDraftHistory = async (running: StartedNimblingsServer) => {
			const store = running.context.graphPreviewStore;
			if (!store) throw new Error("Graph preview reads are missing");
			expect(await store.read(first.preview.graph_preview_id)).toEqual(first.preview);
			expect(await store.readLatestByGraph(first.graph.graph_id)).toEqual(latest.preview);
			expect(await store.listByGraph(first.graph.graph_id)).toEqual([first.preview, latest.preview]);
			expect(running.db.sqlite.prepare("SELECT COUNT(*) AS count FROM graph_snapshots").get()).toEqual({ count: 2 });
			expect(running.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });
		};
		const saved = await save(host, [
			{ key: "models.captain_graph_generator.model_id", value: "gpt-6-astra" },
			{ key: "models.captain_graph_generator.reasoning_effort", value: "high" },
			{ key: "models.flow_runtime.model_id", value: "gpt-5.6-terra" },
			{ key: "models.nimbling_agent.model_id", value: "gpt-5.6-luna" },
			{ key: "skills.project_skills_enabled", value: false },
			{ key: "runtime_limits.max_node_runs_per_flow_run", value: 17 },
			{ key: "image_generation.enabled", value: false },
		]);
		expect(saved.runtime?.state).toBe("pending");
		expect(currentModelSelection(host.context, "captain").model_id).toBe(
			"gpt-6.2-sol",
		);
		const response = await apply(host, saved);
		expect(await response.json()).toMatchObject({
			restart_required: false,
			runtime: {
				state: "applied",
				active_revisions: { project: saved.scopes.project.revision },
			},
		});
		expect(response.status).toBe(200);
		expect(host.url).toBe(url);
		expect(host.db).toBe(db);
		expect(host.context).not.toBe(original);
		await assertDraftHistory(host);
		expect(host.context.maxNodeRunsPerFlowRun).toBe(17);
		expect(
			JSON.stringify(host.context.readCurrentSkillCatalogSnapshot?.()),
		).not.toContain("apply-guide");
		expect(host.context.toolRuntimeManifest?.capabilities).toContainEqual(
			expect.objectContaining({
				capability_id: "runtime.image.openai",
				status: "unavailable",
				reason: "Image generation is disabled in settings.",
			}),
		);
		expect(currentModelSelection(host.context, "flow").model_id).toBe(
			"gpt-5.6-terra",
		);
		expect(currentModelSelection(host.context, "nimbling").model_id).toBe(
			"gpt-5.6-luna",
		);
		await captainMessage(host, "after_apply");
		expect(adapter.requests.map((request) => request.model.model_id)).toEqual([
			"gpt-6.2-sol",
			"gpt-6-astra",
		]);
		expect(adapter.requests[1]?.inference?.reasoning_effort).toBe("high");
		const current = host.context;
		expect((await apply(host, await read(host))).status).toBe(200);
		expect(host.context).toBe(current);
		await host.close();
		hosts.splice(hosts.indexOf(host), 1);
		console.info(
			`SETTINGS-INHERIT-APPLY-001 closed pid=${process.pid} url=${url}`,
		);
		const restarted = await start({ ...f, modelAdapters: [adapter] });
		await assertDraftHistory(restarted);
		expect((await read(restarted)).runtime?.state).toBe("applied");
		expect(currentModelSelection(restarted.context, "captain").model_id).toBe(
			"gpt-6-astra",
		);
		expect(
			restarted.db.sqlite
				.prepare("SELECT COUNT(*) AS count FROM turns WHERE status='completed'")
				.get(),
		).toMatchObject({ count: 2 });
	});

	it("preserves explicit fake/Replay model injection through Apply", async () => {
		const f = fixture();
		const adapter = new CapturingAdapter();
		const injected = { provider_id: "fake", model_id: "explicit-injected" };
		const host = await start({
			...f,
			modelAdapters: [adapter],
			model: injected,
			graphGeneratorModel: injected,
		});
		const saved = await save(host, [
			{ key: "models.captain_graph_generator.model_id", value: "gpt-6-astra" },
		]);
		expect((await apply(host, saved)).status).toBe(200);
		await captainMessage(host, "injected_after_apply");
		expect(adapter.requests[0]?.model).toEqual(injected);
	});

	it("rejects Apply during a real Captain ModelCall in another Session without interrupting it", async () => {
		const f = fixture();
		const second = (
			await openSessionDb({
				session_id: "second",
				project_root: f.workspaceRoot,
			})
		).db;
		await ensureCaptainSessionFacts(second, undefined, undefined);
		await closeSessionDb(second);
		const adapter = new CapturingAdapter({ id: "openai" });
		const entered = deferred();
		const release = deferred();
		adapter.before = async () => {
			entered.resolve();
			await release.promise;
		};
		const host = await start({ ...f, modelAdapters: [adapter] });
		const saved = await save(host, [
			{ key: "runtime_limits.max_node_runs_per_flow_run", value: 19 },
		]);
		const request = fetch(`${host.url}/sessions/second/captain-turns`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_command_id: "busy_second",
				payload: {
					message_text: "Stay busy.",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			}),
		});
		try {
			await entered.promise;
			expect((await apply(host, saved)).status).toBe(409);
			expect((await read(host)).runtime?.state).toBe("pending");
			expect(
				host
					.getSessionDb("second")
					?.sqlite.prepare("SELECT status FROM turns")
					.get(),
			).toMatchObject({ status: "running" });
		} finally {
			release.resolve();
		}
		expect((await request).status).toBeLessThan(300);
		await expect
			.poll(() =>
				host
					.getSessionDb("second")
					?.sqlite.prepare("SELECT status FROM turns")
					.get(),
			)
			.toMatchObject({ status: "completed" });
		expect((await apply(host, saved)).status).toBe(200);
	});

	it("retains waiting FlowRun work and rejects Apply after recovery", async () => {
		const f = fixture();
		const host = await start({
			...f,
			modelAdapters: [new FakeProviderAdapter({ id: "openai" })],
		});
		await persistCompiledGraph(
			host.db,
			"waiting_graph",
			createGraphFixtureBuilder()
				.start("start")
				.inputNode("input", { prompt: "Continue?" })
				.end("end")
				.edge("a", "start", "input")
				.edge("b", "input", "end")
				.build(),
		);
		const run = await host.context.flowRunService.startGraphVersionRun({
			graphVersionId: "waiting_graph",
			clientCommandId: "waiting_run",
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_captain",
			},
		});
		if (run.status !== "accepted") throw new Error("Expected FlowRun.");
		await expect
			.poll(async () => (await readFlowRun(host.db, run.flowRunId))?.status)
			.toBe("waiting_input");
		await host.close();
		hosts.splice(hosts.indexOf(host), 1);
		console.info(
			`SETTINGS-INHERIT-APPLY-001 closed pid=${process.pid} url=${host.url}`,
		);
		const restarted = await start({
			...f,
			modelAdapters: [new FakeProviderAdapter({ id: "openai" })],
		});
		const saved = await save(restarted, [
			{ key: "runtime_limits.max_node_runs_per_flow_run", value: 22 },
		]);
		expect((await apply(restarted, saved)).status).toBe(409);
		// Reopen parks even an InputNode wait (793561dc). It still owns work,
		// so Apply remains refused before and after the explicit Continue.
		expect((await readFlowRun(restarted.db, run.flowRunId))?.status).toBe("paused");
		expect(await restarted.context.executionControlService!.resumeFlowRun({
			flowRunId: run.flowRunId, clientCommandId: "continue_waiting_after_reopen", requestedBy: { actorId: "actor_captain" },
		})).toMatchObject({ status: "completed" });
		expect((await readFlowRun(restarted.db, run.flowRunId))?.status).toBe(
			"waiting_input",
		);
		expect((await apply(restarted, saved)).status).toBe(409);
	});

	it("retains the exact Shell supervisor after a failed stop and refuses retained cleanup owners", async () => {
		const f = fixture();
		const host = await start({
			...f,
			modelAdapters: [new FakeProviderAdapter({ id: "openai" })],
		});
		const supervisor = host.context
			.shellProcessSnapshotSource as ShellProcessSupervisor;
		const stop = supervisor.stop.bind(supervisor);
		let stops = 0;
		supervisor.stop = async (processRef) => ({
			...(await stop(processRef)),
			status: ++stops === 1 ? "kill_failed" : "stopped",
		});
		expect((await supervisor.stop("retained_process")).status).toBe(
			"kill_failed",
		);
		const saved = await save(host, [
			{ key: "runtime_limits.max_node_runs_per_flow_run", value: 23 },
		]);
		const tools = host.context.toolInvocationService;
		if (!tools) throw new Error("Tool service missing.");
		const original = tools.hasPendingTerminalPersistenceCleanups;
		tools.hasPendingTerminalPersistenceCleanups = () => true;
		expect((await apply(host, saved)).status).toBe(409);
		tools.hasPendingTerminalPersistenceCleanups = original;
		expect((await apply(host, saved)).status).toBe(200);
		expect(host.context.shellProcessSnapshotSource).toBe(supervisor);
		expect((await supervisor.stop("retained_process")).status).toBe("stopped");
	});

	it("releases the Apply gate when terminal work is still unwinding and closes safely", async () => {
		const f = fixture();
		const host = await start({
			...f,
			modelAdapters: [new FakeProviderAdapter({ id: "openai" })],
		});
		const pending = deferred();
		const service = host.context.captainInteractionService;
		if (!service) throw new Error("Captain service missing.");
		service.waitForIdle = () => pending.promise;
		const saved = await save(host, [
			{ key: "runtime_limits.max_node_runs_per_flow_run", value: 25 },
		]);
		const response = await apply(host, saved);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			message: expect.stringContaining("still finishing"),
		});
		expect((await fetch(`${host.url}/sessions/${host.sessionId}`)).status).toBe(
			200,
		);
		const closing = host.close();
		pending.resolve();
		await closing;
		hosts.splice(hosts.indexOf(host), 1);
		console.info(
			`SETTINGS-INHERIT-APPLY-001 closed pid=${process.pid} url=${host.url}`,
		);
		await expect(fetch(`${host.url}/settings`)).rejects.toThrow();
	});

	it("keeps the old context and database usable after a real preparation failure, then retries", async () => {
		const f = fixture();
		const adapter = new CapturingAdapter({ id: "openai" });
		let failConstruction = false;
		Object.defineProperty(adapter, "id", { get() {
			if (failConstruction) throw new Error("PRIVATE adapter construction error");
			return "openai";
		} });
		const host = await start({ ...f, modelAdapters: [adapter] });
		const original = host.context;
		const saved = await save(host, [{ key: "models.captain_graph_generator.model_id", value: "gpt-6-astra" }]);
		failConstruction = true;
		const rejected = await apply(host, saved);
		expect(rejected.status).toBe(400);
		expect(JSON.stringify(await rejected.json())).not.toContain("PRIVATE");
		expect(host.context).toBe(original);
		expect((await read(host)).runtime?.state).toBe("pending");
		failConstruction = false;
		await captainMessage(host, "rollback_old_model");
		expect(adapter.requests[0]?.model.model_id).toBe("gpt-6.2-sol");
		expect((await apply(host, saved)).status).toBe(200);
		await captainMessage(host, "rollback_retry_new_model");
		expect(adapter.requests[1]?.model.model_id).toBe("gpt-6-astra");
	});

	it("synchronously gates requests, concurrent Apply and close without races", async () => {
		const gate = createSettingsRuntimeGate();
		const releaseRequest = gate.beginRequest();
		await expect(gate.apply(async () => {})).rejects.toMatchObject({
			statusCode: 409,
		});
		releaseRequest();
		releaseRequest();
		const finish = deferred();
		const applying = gate.apply(() => finish.promise);
		expect(() => gate.beginRequest()).toThrow("applying");
		await expect(gate.apply(async () => {})).rejects.toMatchObject({
			statusCode: 409,
		});
		let closed = false;
		const closing = gate.close().then(() => {
			closed = true;
		});
		await Promise.resolve();
		expect(closed).toBe(false);
		finish.resolve();
		await applying;
		await closing;
		expect(() => gate.beginRequest()).toThrow("closing");
		await expect(gate.apply(async () => {})).rejects.toMatchObject({
			statusCode: 409,
		});
	});
});
