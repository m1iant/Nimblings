import { describe, expect, it } from "vitest";
import { createModelCancellationController } from "../../../../../model/cancellation";
import { generateDurableModel } from "../../../../../model";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import type { ModelCallPersistenceEvent, ModelProviderAdapter, ModelRequest, ModelStreamEvent } from "../../../../../model";

// Outside a named Agent's host close, a durable write that fails while a model call streams (progress, request diagnostics, a
// provider debug payload) is still one failure of that model call, as it always was: the call gets a failed terminal and the caller
// sees a failed response, so the Turn can end with a definite outcome. Only when the call carries the host-close authority and the
// host is closing is the storage error passed on as it is (model-host-closing-yield.test.ts, M09).

const request = (): ModelRequest => ({
	model: { provider_id: "fake", model_id: "storage-error" },
	input: [{ kind: "context", role_hint: "user", layer: "node_tasks", title: "Prompt", text: "Answer.", priority: 5 }],
	provenance: { session_id: "storage_error_session", conversation_id: "captain", turn_id: "turn", actor_id: "actor_captain" },
});

type Boundary = "progress" | "diagnostics" | "debug";

function fixture(boundary: Boundary) {
	const persistence = createInMemoryModelCallPersistence();
	const error = new Error(`storage failure at ${boundary}`);
	const append = persistence.appendEvent.bind(persistence);
	persistence.appendEvent = (event: ModelCallPersistenceEvent) => {
		if (boundary === "progress" && event.event_type === "model.model_call.progress") throw error;
		if (boundary === "diagnostics" && event.event_type === "model.model_call.request_diagnostics") throw error;
		return append(event);
	};
	if (boundary === "debug") persistence.writeArtifact = () => { throw error; };
	const capabilities = new FakeProviderAdapter();
	const adapter: ModelProviderAdapter = {
		id: "fake", capabilities: (model) => capabilities.capabilities(model),
		async *stream(input): AsyncIterable<ModelStreamEvent> {
			if (boundary === "diagnostics") await input.onRequestDiagnostics?.({ version: 1, phase: "response", status: 200, request_id: null, turn_state_sha256: null });
			if (boundary === "debug") await input.debug?.onProviderRequest?.({ provider_id: "fake", model_id: "storage-error", kind: "request", mime: "application/json", body: {} });
			yield { kind: "text_delta", text: "An answer." };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		},
	};
	return { persistence, adapter, error };
}

const terminals = (persistence: ReturnType<typeof createInMemoryModelCallPersistence>) => persistence.events.filter((event) => event.response !== undefined);

describe("a durable write that fails while a model call streams, outside a named Agent's host close", () => {
	for (const boundary of ["progress", "diagnostics", "debug"] as const) for (const authority of ["unmarked", "marked, not closing"] as const) {
		it(`${boundary} write fails (${authority}): the call ends as one failed model call with a failed terminal`, async () => {
			const f = fixture(boundary);
			const cancellation = createModelCancellationController();
			const response = await generateDurableModel({
				request: request(), persistence: f.persistence, adapter: f.adapter, cancellation,
				persistProviderDebugPayloads: boundary === "debug",
				...(authority === "unmarked" ? {} : { shouldYieldForHostClose: () => false }),
			});
			expect(response).toMatchObject({ status: "failed" });
			expect(JSON.stringify(response)).toContain(`storage failure at ${boundary}`);
			expect(terminals(f.persistence).map((event) => event.event_type)).toEqual(["model.model_call.failed"]);
		});
	}
});
