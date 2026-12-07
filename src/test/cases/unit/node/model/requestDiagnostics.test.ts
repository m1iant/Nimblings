import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { modelRequestDiagnosticsSchema } from "../../../../../core/contracts/modelRequestDiagnostics";
import { ProviderRequestDiagnosticsTracker, providerResponseDiagnostics } from "../../../../../model/providers/http/requestDiagnostics";
import { HttpModelProviderAdapter } from "../../../../../model/providers/http/httpProviderAdapter";
import type { AdapterStreamInput } from "../../../../../model";

const input = (turn = "turn_1", session = "session_1"): AdapterStreamInput => ({ request: {
	model: { provider_id: "openai", model_id: "gpt-6.1-sol" }, input: [],
	provenance: { session_id: session, conversation_id: "conversation_captain", turn_id: turn },
}, call_context: { model_call_id: "model_call_1", operation_id: "model_call_1" } });
const message = (content: string) => ({ role: "user", content });
const body = (items = [message("private source text")]) => ({ instructions: "private instructions", tools: [],
	prompt_cache_key: "nimblings:conversation_captain", model: "gpt-6.1-sol", input: items });
const headers = (state?: string) => new Headers({ "session-id": "session-route", "thread-id": "thread-route",
	...(state ? { "x-codex-turn-state": state } : {}), authorization: "Bearer NEVER_RECORD_THIS" });

describe("actual provider request diagnostics", () => {
	it("records stable per-item prefixes and pinpoints a changed old item separately from routing", () => {
		const tracker = new ProviderRequestDiagnosticsTracker();
		const record = (value: ReturnType<typeof body>, state = "opaque-token") => tracker.request(input(), value, JSON.stringify(value), headers(state));
		const first = record(body());
		const appended = record(body([message("private source text"), message("new work")]));
		expect(appended.previous).toMatchObject({ same_turn: true, prefix_preserved: true, common_prefix_items: 1,
			prompt_cache_key_same: true, routing_same: { session_id: true, thread_id: true, turn_state: true }, fields_same: { instructions: true, tools: true, options: true } });
		expect(appended.input.items[0].prefix_sha256).toBe(first.input.items[0].prefix_sha256);
		const changed = record(body([message("changed old source"), message("new work")]), "changed-route");
		expect(changed.previous).toMatchObject({ prefix_preserved: false, common_prefix_items: 0, routing_same: { turn_state: false } });
		expect(modelRequestDiagnosticsSchema.parse(changed)).toEqual(changed);
		const saved = JSON.stringify(changed);
		for (const secret of ["private source text", "changed old source", "private instructions", "opaque-token", "changed-route", "NEVER_RECORD_THIS"])
			expect(saved).not.toContain(secret);
	});

	it("distinguishes a new Turn and isolates identical Captain conversation ids in different Sessions", () => {
		const tracker = new ProviderRequestDiagnosticsTracker(), value = body();
		tracker.request(input(), value, JSON.stringify(value), headers());
		expect(tracker.request(input("turn_2"), value, JSON.stringify(value), headers()).previous?.same_turn).toBe(false);
		expect(tracker.request(input("turn_2", "other_session"), value, JSON.stringify(value), headers()).previous).toBeNull();
	});

	it("compares complete routing identifiers even beyond the retained display limit", () => {
		const tracker = new ProviderRequestDiagnosticsTracker(), value = body();
		const prefix = "x".repeat(512);
		const record = (suffix: string) => {
			value.prompt_cache_key = prefix + suffix;
			return tracker.request(input(), value, JSON.stringify(value), new Headers({ "session-id": prefix + suffix, "thread-id": prefix + suffix }));
		};
		record("a");
		expect(record("a").previous).toMatchObject({ prompt_cache_key_same: true, routing_same: { session_id: true, thread_id: true } });
		expect(record("b").previous).toMatchObject({ prompt_cache_key_same: false, routing_same: { session_id: false, thread_id: false } });
	});

	it("bounds sampled item hashes and remembered conversations without hiding a middle-prefix change", () => {
		const tracker = new ProviderRequestDiagnosticsTracker();
		const value = body(Array.from({ length: 600 }, (_, i) => message(`secret_${i}`)));
		tracker.request(input(), value, JSON.stringify(value), headers());
		value.input[300] = message("changed middle");
		const next = tracker.request(input(), value, JSON.stringify(value), headers());
		expect(next.input.items).toHaveLength(256);
		expect(next.input.omitted_item_count).toBe(344);
		expect(next.previous?.common_prefix_items).toBe(300);
		expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThan(64 * 1024);
		for (let i = 0; i < 65; i++) tracker.request(input("turn_1", `other_${i}`), value, JSON.stringify(value), headers());
		expect(tracker.request(input(), value, JSON.stringify(value), headers()).previous).toBeNull();
	});

	it("keeps diagnostics for failed HTTP calls with no usage, and hashes the bytes actually sent", async () => {
		const facts: unknown[] = [];
		let wire = "";
		const adapter = new HttpModelProviderAdapter({ provider_id: "openai", api_key_env: "FIXTURE", readEnv: () => "private-key", liveProviderCalls: true,
			fetch: async (ignoredUrl, init) => {
				wire = String(init?.body);
				return new Response("busy", { status: 503, headers: { "x-request-id": "request-123", "x-codex-turn-state": "private-route" } });
			} });
		const stream = input();
		stream.request.input = [{ kind: "context", layer: "base_instructions", priority: 1, text: "actual source", role_hint: "user" }];
		for await (const ignoredEvent of adapter.stream({ ...stream, onRequestDiagnostics: (fact) => { facts.push(fact); } })) { /* drain */ }
		expect(facts).toHaveLength(2);
		expect(facts[0]).toMatchObject({ phase: "request", wire: { sha256: createHash("sha256").update(wire).digest("hex"), bytes: Buffer.byteLength(wire) } });
		expect(facts[1]).toEqual(providerResponseDiagnostics(new Response(null, { status: 503, headers: { "x-request-id": "request-123", "x-codex-turn-state": "private-route" } })));
		expect(JSON.stringify(facts)).not.toContain("private-route");
		expect(JSON.stringify(facts)).not.toContain("actual source");
	});

	it("reports unknown full-prefix equality outside the bounded comparison window", () => {
		const tracker = new ProviderRequestDiagnosticsTracker();
		const value = body(Array.from({ length: 4097 }, () => message("bounded comparison")));
		tracker.request(input(), value, JSON.stringify(value), headers());
		const next = tracker.request(input(), value, JSON.stringify(value), headers());
		expect(next.input.items).toHaveLength(256);
		expect(next.input.omitted_item_count).toBe(3841);
		expect(next.previous).toMatchObject({ common_prefix_items: null, prefix_preserved: null });
	});
});
