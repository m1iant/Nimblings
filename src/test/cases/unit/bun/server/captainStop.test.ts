import { describe, expect, it } from "vitest";

import { createCaptainStopCapabilities } from "../../../../../server/captain/captainStop";
import { cancelAgentSpawnNotifyChild } from "../../../../../storage";
import { agentStopResult } from "../../../../../tools/builtins/agentStopTool";

import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
} from "../../../../../server";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import type { SessionDbHandle } from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// Captain stops exactly one background spawn by its spawn id.

type Round = { text: string } | { toolCalls: ModelToolCall[] };

class RoutingAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly capabilitiesDelegate = new FakeProviderAdapter();
	readonly captainRequests: ModelRequest[] = [];
	constructor(private readonly respond: (request: ModelRequest, captainCall: number) => Promise<Round>) {}
	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.capabilitiesDelegate.capabilities(selection);
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const isCaptain = input.request.provenance?.actor_id === "actor_captain";
		if (isCaptain) this.captainRequests.push(structuredClone(input.request));
		const round = await this.respond(input.request, isCaptain ? this.captainRequests.length : 0);
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			return;
		}
		for (const toolCall of round.toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
		yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: round.toolCalls } };
	}
}

const text = (request: ModelRequest) => request.input.map((item) => item.text ?? "").join("\n");
const spawnTo = (id: string, prompt: string, mode: "foreground" | "background" = "background"): ModelToolCall => ({
	tool_call_id: id,
	tool_id: "tool:agent.spawn",
	arguments_json: { prompt, mode, target: { kind: "teammate", teammate_id: "reviewer" } },
});
const stopCall = (id: string, agentSpawnId: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:agent.stop", arguments_json: { agent_spawn_id: agentSpawnId } });

function gate() {
	let open!: () => void;
	const opened = new Promise<void>((resolve) => { open = resolve; });
	return { opened, open };
}

async function until(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function captainContext(db: SessionDbHandle, adapter: ModelProviderAdapter, suffix: string) {
	const clock = createDeterministicClock({ now: "2026-10-29T00:00:00.000Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`captain-agent-stop-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: `captain-agent-stop-${suffix}` },
		graphGeneratorModel: { provider_id: "fake", model_id: `captain-agent-stop-${suffix}` },
		modelAdapters: [adapter],
		shellRuntime: "disabled",
		teammateRegistry: teammateRegistryFor(teammateDefinition("reviewer", "REVIEWER-PROMPT")),
	});
}

function submit(context: Awaited<ReturnType<typeof captainContext>>, id: string, message: string) {
	return postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
		client_command_id: `client_${id}`,
		payload: {
			message_text: message,
			conversation_id: "conversation_captain",
			requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
		},
	});
}

const captainTurns = (db: SessionDbHandle) => db.sqlite.prepare("SELECT turn_id, status FROM turns WHERE conversation_id='conversation_captain' ORDER BY turn_ordinal").all() as Array<{ turn_id: string; status: string }>;
const childStatus = (db: SessionDbHandle, prompt: string) => (db.sqlite.prepare(`SELECT child.status FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
	JOIN conversation_items input ON input.item_id=child.input_item_id WHERE json_extract(input.json_body,'$.text')=?`).get(prompt) as { status: string } | undefined)?.status;
const spawnId = (db: SessionDbHandle, prompt: string) => (db.sqlite.prepare(`SELECT spawn.agent_spawn_id FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
	JOIN conversation_items input ON input.item_id=child.input_item_id WHERE json_extract(input.json_body,'$.text')=?`).get(prompt) as { agent_spawn_id: string }).agent_spawn_id;

describe("tool:agent.stop from Captain", () => {
	it("stops one running notify spawn of an earlier Turn, delivers the stop notice once, and is idempotent", async () => {
		const db = await openTempSessionDb();
		const held = gate();
		let stopRequested = false;
		const adapter = new RoutingAdapter(async (request, captainCall) => {
			if (captainCall === 0) {
				if (text(request).includes("CHILD-STOP-ME")) { await held.opened; return { text: "late result that must not be reported" }; }
				return { text: "other child" };
			}
			if (captainCall === 1) return { toolCalls: [spawnTo("spawn_slow", "CHILD-STOP-ME")] };
			if (captainCall === 2) return { text: "Started it." };
			// Second user message: stop the spawn of the first Turn, then again.
			if (!stopRequested && text(request).includes("CAPTAIN-STOP-NOW")) { stopRequested = true; return { toolCalls: [stopCall("stop_1", spawnId(db, "CHILD-STOP-ME"))] }; }
			if (captainCall === 4) return { toolCalls: [stopCall("stop_2", spawnId(db, "CHILD-STOP-ME"))] };
			return { text: `Reply ${captainCall}.` };
		});
		const context = await captainContext(db, adapter, "stop");
		try {
			expect((await submit(context, "first", "CAPTAIN-START")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-STOP-ME") === "running", "the child to run");
			expect((await submit(context, "second", "CAPTAIN-STOP-NOW")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-STOP-ME") === "cancelled", "the child to be stopped");
			await until(() => captainTurns(db).length >= 3 && captainTurns(db).every((turn) => turn.status === "completed"), "the stop notice Turn", 15_000);
		} finally {
			held.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const results = db.sqlite.prepare(`SELECT tool.tool_invocation_id, item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id
			WHERE tool.tool_id='tool:agent.stop' ORDER BY item.item_ordinal`).all() as Array<{ json_body: string }>;
		expect(results).toHaveLength(2);
		expect(JSON.parse(results[0]!.json_body)).toMatchObject({ ok: true, payload: { structured: { status: "stopped", child_status: "cancelled" } } });
		expect(JSON.parse(results[1]!.json_body)).toMatchObject({ ok: true, payload: { structured: { status: "already_terminal", child_status: "cancelled" } } });
		// One notice, by the cancelled round's ordinary spawn notice; the late provider output never reaches Captain.
		const notices = db.sqlite.prepare(`SELECT item.text_body FROM agent_spawn_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id`).all() as Array<{ text_body: string }>;
		expect(notices).toHaveLength(1);
		expect(notices[0]!.text_body).toContain("was stopped before it finished");
		expect(adapter.captainRequests.some((request) => text(request).includes("late result that must not be reported"))).toBe(false);
	});

	it("refuses an unknown spawn id, correctably", async () => {
		const db = await openTempSessionDb();
		const adapter = new RoutingAdapter(async (ignoredRequest, captainCall) =>
			captainCall === 1 ? { toolCalls: [stopCall("stop_unknown", "tool_invocation_not_a_spawn")] } : { text: "Noted." });
		const context = await captainContext(db, adapter, "unknown");
		try {
			expect((await submit(context, "unknown", "CAPTAIN-UNKNOWN")).body).toMatchObject({ status: "completed" });
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const row = db.sqlite.prepare(`SELECT item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_id='tool:agent.stop'`).get() as { json_body: string };
		expect(JSON.parse(row.json_body)).toMatchObject({ ok: false, error: { code: "agent_spawn_not_found" } });
	});
	it("refuses to stop a wait spawn, and a queued notify child of the same Teammate is stopped without touching the running one", async () => {
		const db = await openTempSessionDb();
		const held = gate();
		let phase = 0;
		const adapter = new RoutingAdapter(async (request, captainCall) => {
			if (captainCall === 0) {
				if (text(request).includes("CHILD-RUNNING")) { await held.opened; return { text: "running child done" }; }
				if (text(request).includes("CHILD-WAIT")) return { text: "wait child done" };
				return { text: "queued child result" };
			}
			if (captainCall === 1) return { toolCalls: [spawnTo("spawn_wait", "CHILD-WAIT", "foreground")] };
			if (captainCall === 2) return { toolCalls: [spawnTo("spawn_running", "CHILD-RUNNING")] };
			if (captainCall === 3) return { toolCalls: [spawnTo("spawn_queued", "CHILD-QUEUED")] };
			if (text(request).includes("CAPTAIN-STOP-QUEUED") && phase === 0) {
				phase = 1;
				return { toolCalls: [stopCall("stop_wait", spawnId(db, "CHILD-WAIT")), stopCall("stop_queued", spawnId(db, "CHILD-QUEUED"))] };
			}
			return { text: `Reply ${captainCall}.` };
		});
		const context = await captainContext(db, adapter, "queued");
		try {
			expect((await submit(context, "first", "CAPTAIN-START")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-RUNNING") === "running", "the first child to run");
			expect((await submit(context, "second", "CAPTAIN-STOP-QUEUED")).body).toMatchObject({ status: "completed" });
			expect(childStatus(db, "CHILD-QUEUED")).toBe("cancelled");
			expect(childStatus(db, "CHILD-RUNNING")).toBe("running");
			held.open();
			await until(() => childStatus(db, "CHILD-RUNNING") === "completed", "the running child to finish normally", 15_000);
		} finally {
			held.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const results = db.sqlite.prepare(`SELECT item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id
			WHERE tool.tool_id='tool:agent.stop' ORDER BY item.item_ordinal`).all() as Array<{ json_body: string }>;
		expect(JSON.parse(results[0]!.json_body)).toMatchObject({ ok: false, error: { code: "agent_stop_requires_background" } });
		expect(JSON.parse(results[1]!.json_body)).toMatchObject({ ok: true, payload: { structured: { status: "stopped" } } });
	});
	it("stops the running notify child and the next queued round of the same Teammate still starts and reports", async () => {
		const db = await openTempSessionDb();
		const held = gate();
		let phase = 0;
		let teammateCalls = 0;
		const adapter = new RoutingAdapter(async (request, captainCall) => {
			if (captainCall === 0) {
				// A Teammate keeps one Conversation, so the earlier prompt stays in later requests: only the first call is held.
				if (teammateCalls++ === 0) { await held.opened; return { text: "stale" }; }
				return { text: "next child result" };
			}
			if (captainCall === 1) return { toolCalls: [spawnTo("spawn_running", "CHILD-RUNNING")] };
			if (captainCall === 2) return { toolCalls: [spawnTo("spawn_next", "CHILD-NEXT")] };
			if (text(request).includes("CAPTAIN-STOP-RUNNING") && phase === 0) { phase = 1; return { toolCalls: [stopCall("stop_running", spawnId(db, "CHILD-RUNNING"))] }; }
			return { text: `Reply ${captainCall}.` };
		});
		const context = await captainContext(db, adapter, "next");
		try {
			expect((await submit(context, "first", "CAPTAIN-START")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-RUNNING") === "running", "the first child to run");
			expect((await submit(context, "second", "CAPTAIN-STOP-RUNNING")).body).toMatchObject({ status: "completed" });
			await until(() => childStatus(db, "CHILD-RUNNING") === "cancelled", "the running child to be stopped");
			// The fake provider ignores the abort signal, so let its call return now (a real provider call is aborted).
			held.open();
			await until(() => childStatus(db, "CHILD-NEXT") === "completed", "the queued next round to start and finish", 5_000);
			await until(() => (db.sqlite.prepare("SELECT count(*) AS n FROM agent_spawn_deliveries").get() as { n: number }).n === 2, "both notices", 15_000);
		} finally {
			held.open();
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
		const notices = db.sqlite.prepare("SELECT item.text_body FROM agent_spawn_deliveries d JOIN conversation_items item ON item.item_id=d.item_id").all() as Array<{ text_body: string }>;
		expect(notices.some((n) => n.text_body.includes("was stopped before it finished"))).toBe(true);
		expect(notices.some((n) => n.text_body.includes("next child result"))).toBe(true);
	});

	it("stops the child's background commands through the process controller and reports ones it cannot confirm", async () => {
		for (const mode of ["stopped", "kill_failed", "throws", "no_controller"] as const) {
			const db = await openTempSessionDb();
			const held = gate();
			const adapter = new RoutingAdapter(async (request, captainCall) => {
				if (captainCall === 0) { await held.opened; return { text: "stale" }; }
				if (captainCall === 1) return { toolCalls: [spawnTo("spawn_running", "CHILD-RUNNING")] };
				return { text: "ok" };
			});
			const context = await captainContext(db, adapter, `proc-${mode}`);
			try {
				expect((await submit(context, "first", "CAPTAIN-START")).body).toMatchObject({ status: "completed" });
				await until(() => childStatus(db, "CHILD-RUNNING") === "running", "the child to run");
				const stopCalls: Array<{ processRef: string; reason: string }> = [];
				let heldRef: string | undefined = "proc_fake_1";
				const controller = {
					snapshot: (ref: string) => (ref === heldRef ? ({} as never) : undefined),
					stop: async (input: { processRef: string; reason: string }) => {
						stopCalls.push({ processRef: input.processRef, reason: input.reason });
						if (mode === "throws") throw new Error("boom");
						if (mode === "stopped") heldRef = undefined;
						return { process_ref: input.processRef, found: true, status: mode === "stopped" ? "stopped" : "kill_failed" } as never;
					},
				};
				const caps = createCaptainStopCapabilities({
					db: () => db,
					abortFencedTurns: (ids) => context.agentRuntime?.abortFencedTurns(ids),
					shellProcessController: () => (mode === "no_controller" ? undefined : (controller as never)),
					cancelChild: (handle, input) => {
						const real = cancelAgentSpawnNotifyChild(handle, input);
						return real.kind === "cancelled" ? { ...real, shell_process_refs: ["proc_fake_1"] } : real;
					},
				});
				const captainTurn = (captainTurns(db)[0] as { turn_id: string }).turn_id;
				const outcome = await caps.stop({ agent_spawn_id: spawnId(db, "CHILD-RUNNING") }, { provenance: { turn_id: captainTurn } } as never);
				const result = agentStopResult(outcome);
				expect(outcome.status).toBe("stopped");
				if (mode === "stopped") {
					expect(stopCalls).toEqual([{ processRef: "proc_fake_1", reason: "turn_interrupted" }]);
					expect((outcome as { note?: string }).note).toBeUndefined();
				} else {
					expect((outcome as { note?: string }).note).toContain("proc_fake_1");
					expect(result.modelText).toContain("proc_fake_1");
				}
				if (mode === "no_controller") expect(stopCalls).toEqual([]);
			} finally {
				held.open();
				await context.agentRuntime?.stop({ timeoutMs: 5_000 });
			}
		}
	});
});
