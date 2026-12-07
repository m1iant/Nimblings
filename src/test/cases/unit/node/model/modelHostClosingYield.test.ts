import { describe, expect, it } from "vitest";
import { createModelCancellationController } from "../../../../../model/cancellation";
import { isDurableModelCallIntentionalYieldError } from "../../../../../model/intentionalYield";
import { generateDurableModel, generateDurableModelWithRetry } from "../../../../../model";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import type { AdapterStreamInput, ModelCallPersistenceEvent, ModelProviderAdapter, ModelRequest, ModelStreamEvent } from "../../../../../model";

const request = (text = "Respond to the original input."): ModelRequest => ({
	model: { provider_id: "fake", model_id: "host-close" },
	input: [{ kind: "context", role_hint: "user", layer: "node_tasks", title: "Prompt", text, priority: 5 }],
	provenance: { session_id: "host_close_session", conversation_id: "captain", turn_id: "turn", actor_id: "actor_captain" },
});

function fixture(mode: "interrupted" | "failed" | "throws" | "completed", options: { marked?: boolean; closing?: boolean; reason?: "shutdown" | "cancelled" } = {}) {
	const persistence = createInMemoryModelCallPersistence();
	const cancellation = createModelCancellationController();
	const calls: AdapterStreamInput[] = [];
	let closing = false;
	const capabilities = new FakeProviderAdapter();
	const adapter: ModelProviderAdapter = {
		id: "fake", capabilities: (model) => capabilities.capabilities(model),
		async *stream(input): AsyncIterable<ModelStreamEvent> {
			calls.push(input);
			closing = options.closing ?? true;
			cancellation.abort(options.reason ?? "shutdown");
			if (mode === "throws") throw new Error("provider aborted its stream");
			if (mode === "completed") yield { kind: "text_delta", text: "Durable answer." };
			yield { kind: "completed", response: { status: mode === "completed" ? "completed" : mode,
				stop_reason: mode === "completed" ? "stop" : "cancelled",
				...(mode === "completed" ? {} : { error: { code: "cancelled", message: "Provider stream ended", retryable: false } }) } };
		},
	};
	const marker = options.marked === false ? {} : { shouldYieldForHostClose: () => closing };
	return { persistence, cancellation, adapter, calls,
		close() { closing = true; cancellation.abort("shutdown"); },
		input: { request: request(), persistence, cancellation, adapter, ...marker },
	};
}

const terminals = (persistence: ReturnType<typeof createInMemoryModelCallPersistence>) => persistence.events.filter((event) => event.response !== undefined);
async function expectYield(work: Promise<unknown>) {
	let caught: unknown;
	try { await work; } catch (error) { caught = error; }
	expect(caught, "normal host shutdown must yield the named owner").toBeDefined();
	expect(isDurableModelCallIntentionalYieldError(caught)).toBe(true);
}

describe("K13 model host-close authority and persistence boundaries", () => {
	for (const mode of ["interrupted", "failed", "throws"] as const) it(`M01/M03: a marked ${mode} provider leaves only the started call`, async () => {
		const f = fixture(mode);
		await expectYield(generateDurableModel(f.input));
		expect(f.calls).toHaveLength(1);
		expect(terminals(f.persistence)).toEqual([]);
		expect(f.persistence.events.filter((event) => event.event_type === "model.model_call.started")).toHaveLength(1);
		expect(f.calls[0]).not.toHaveProperty("shouldYieldForHostClose");
		expect(f.calls[0]!.request).not.toHaveProperty("shouldYieldForHostClose");
	});

	for (const options of [{ marked: false }, { closing: false }, { reason: "cancelled" as const }]) it(`M02/M04: ${JSON.stringify(options)} retains the original terminal behavior`, async () => {
		const f = fixture("interrupted", options);
		expect(await generateDurableModel(f.input)).toMatchObject({ status: "interrupted" });
		expect(terminals(f.persistence)).toHaveLength(1);
		expect(terminals(f.persistence)[0]?.event_type).toBe("model.model_call.interrupted");
	});

	it("M05: closing immediately after a committed success never rewrites it", async () => {
		const f = fixture("completed", { closing: false });
		const append = f.persistence.appendEvent.bind(f.persistence);
		f.persistence.appendEvent = (event) => { append(event); if (event.event_type === "model.model_call.completed") f.close(); };
		expect(await generateDurableModel(f.input)).toMatchObject({ status: "completed", assistant_text: "Durable answer." });
		expect(terminals(f.persistence).map((event) => event.event_type)).toEqual(["model.model_call.completed"]);
	});

	it("M06: a complete validated response visible with closing is still committed as success", async () => {
		const f = fixture("completed");
		expect(await generateDurableModel(f.input)).toMatchObject({ status: "completed", assistant_text: "Durable answer." });
		expect(terminals(f.persistence).map((event) => event.event_type)).toEqual(["model.model_call.completed"]);
	});

	it("M07: one shutdown does not give an unmarked model the named owner's yield", async () => {
		const f = fixture("interrupted");
		const ordinary = createInMemoryModelCallPersistence();
		const results = await Promise.allSettled([
			generateDurableModel(f.input),
			generateDurableModel({ request: { ...request(), provenance: { ...request().provenance, turn_id: "node_turn", node_run_id: "node" } },
				adapter: f.adapter, persistence: ordinary, cancellation: f.cancellation }),
		]);
		expect(results[0]?.status).toBe("rejected");
		if (results[0]?.status === "rejected") expect(isDurableModelCallIntentionalYieldError(results[0].reason)).toBe(true);
		expect(results[1]).toMatchObject({ status: "fulfilled", value: { status: "interrupted" } });
		expect(terminals(f.persistence)).toEqual([]);
		expect(terminals(ordinary)).toHaveLength(1);
	});

	it("M08: retry passes host-close authority to its active attempt", async () => {
		const f = fixture("interrupted");
		await expectYield(generateDurableModelWithRetry({ ...f.input, retry: { policy: { max_attempts: 3 } } }));
		expect(f.calls).toHaveLength(1);
		expect(terminals(f.persistence)).toEqual([]);
	});

	it("M08: a retry not yet started yields without allocating another operation", async () => {
		const f = fixture("interrupted");
		f.close();
		await expectYield(generateDurableModelWithRetry(f.input));
		expect(f.persistence.events).toEqual([]);
		expect(f.calls).toEqual([]);
	});

	for (const boundary of ["model.model_call.progress", "model.model_call.completed"] as const) it(`M09: a ${boundary} storage error remains the actual error even if it starts shutdown`, async () => {
		const f = fixture("completed", { closing: false });
		const error = new Error(`actual storage error at ${boundary}`);
		const append = f.persistence.appendEvent.bind(f.persistence);
		f.persistence.appendEvent = (event: ModelCallPersistenceEvent) => {
			if (event.event_type === boundary) { f.close(); throw error; }
			append(event);
		};
		await expect(generateDurableModel(f.input)).rejects.toBe(error);
		expect(terminals(f.persistence)).toEqual([]);
		expect(f.calls).toHaveLength(boundary === "model.model_call.progress" ? 0 : 1);
	});

	for (const callback of ["diagnostics", "debug"] as const) it(`M09: a ${callback} write inside the provider keeps its storage error`, async () => {
		const f = fixture("completed");
		const error = new Error(`actual ${callback} storage failure`);
		const append = f.persistence.appendEvent.bind(f.persistence);
		f.persistence.appendEvent = (event) => {
			if (event.event_type === "model.model_call.request_diagnostics") { f.close(); throw error; }
			append(event);
		};
		f.persistence.writeArtifact = () => { f.close(); throw error; };
		const adapter: ModelProviderAdapter = { ...f.adapter, async *stream(input) {
			// Even a provider which catches callback errors cannot substitute a model failure.
			try {
				if (callback === "diagnostics") await input.onRequestDiagnostics?.({ version: 1, phase: "response", status: 200, request_id: null, turn_state_sha256: null });
				else await input.debug?.onProviderRequest?.({ provider_id: "fake", model_id: "host-close", kind: "request", mime: "application/json", body: {} });
			} catch { /* provider catches its callback */ }
			yield { kind: "failed", error: { code: "cancelled", message: "provider aborted", retryable: false } };
		} };
		await expect(generateDurableModel({ ...f.input, adapter, persistProviderDebugPayloads: true })).rejects.toBe(error);
		expect(terminals(f.persistence)).toEqual([]);
	});
});
