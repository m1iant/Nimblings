import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { postCaptainUserMessageRoute, startNimblingsServer, type StartedNimblingsServer } from "../../../../../server";
import type { SettingsReadDTO } from "../../../../../server/settings/settingsContracts";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { testTime } from "../../../../support/common/testTime";

// Applying Settings replaces the session's runtime; the reminder timer belongs to the context,
// so the new one must be armed (and what came due meanwhile fired) without waiting for a Captain Turn.

const fixtures: string[] = [];
const hosts: StartedNimblingsServer[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const host of hosts.splice(0)) await host.close();
	for (const root of fixtures.splice(0)) {
		rmSync(root, { recursive: true, force: true });
		expect(existsSync(root)).toBe(false);
	}
});

class ScriptedAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly delegate = new FakeProviderAdapter();
	readonly requests: ModelRequest[] = [];
	capabilities(selection: ModelProviderRef): ModelCapabilities { return this.delegate.capabilities(selection); }
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(structuredClone(input.request));
		const seen = input.request.input.map((item) => item.text ?? "").join("\n");
		if (this.requests.length === 1) {
			const toolCalls = [{ tool_call_id: "set_reminder", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 600, note: "after the settings change" } }];
			for (const toolCall of toolCalls) yield { kind: "tool_call_completed", tool_call: toolCall };
			yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls", tool_calls: toolCalls } };
			return;
		}
		yield { kind: "text_delta", text: seen.includes("[Runtime notice, not a user message] Reminder") ? "Read the reminder." : "Scheduled." };
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}

function movableClock() {
	const start = Date.now();
	let offset = 0;
	let ticks = 0;
	return { now: () => new Date(start + offset + ++ticks).toISOString(), advance: (ms: number) => { offset += ms; } };
}

async function setup() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-reminder-settings-"));
	fixtures.push(root);
	const workspaceRoot = join(root, "workspace");
	const globalDir = join(root, "global");
	const globalConfigPath = join(globalDir, "config.json");
	mkdirSync(workspaceRoot, { recursive: true });
	mkdirSync(globalDir, { recursive: true });
	writeFileSync(globalConfigPath, "{}");
	const clock = movableClock();
	const adapter = new ScriptedAdapter();
	const model = { provider_id: "fake", model_id: "reminder-settings" };
	const host = await startNimblingsServer({ workspaceRoot, skillUserHome: join(root, "home"), globalConfigPath, port: 0, liveProviderCalls: false,
		modelAdapters: [adapter], model, graphGeneratorModel: model, now: clock.now });
	hosts.push(host);
	const result = await postCaptainUserMessageRoute(host.context, { sessionId: host.sessionId }, {
		client_command_id: "reminder_settings_message",
		payload: { message_text: "Look again later.", conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	});
	expect(result.body.status).toBe("completed");
	return { host, clock, adapter };
}

async function applySettings(host: StartedNimblingsServer) {
	const read = async () => (await (await fetch(`${host.url}/settings`)).json()) as SettingsReadDTO;
	const settings = await read();
	const saved = await fetch(`${host.url}/settings/project`, {
		method: "PUT", headers: { "content-type": "application/json" },
		body: JSON.stringify({ revision: settings.scopes.project.revision, changes: [{ key: "runtime_limits.max_node_runs_per_flow_run", value: 17 }] }),
	});
	expect(saved.status).toBe(200);
	const next = (await saved.json()) as SettingsReadDTO;
	const response = await fetch(`${host.url}/settings/apply`, {
		method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ revisions: { global: next.scopes.global.revision, project: next.scopes.project.revision } }),
	});
	expect(response.status).toBe(200);
}

const count = (host: StartedNimblingsServer, sql: string) => (host.db.sqlite.prepare(sql).get() as { n: number }).n;

describe("reminders and an applied Settings change", () => {
	it("arms the replacement runtime's timer for a reminder that is not due yet", async () => {
		const { host } = await setup();
		const before = host.context;
		const timers = vi.spyOn(globalThis, "setTimeout");
		await applySettings(host);
		expect(host.context).not.toBe(before);
		// A timer for roughly the remaining 10 minutes was set by the new context (the old one's was disposed with it).
		const delays = timers.mock.calls.map((call) => Number(call[1])).filter((delay) => delay > 300_000 && delay <= 600_000);
		expect(delays.length).toBeGreaterThan(0);
		expect(count(host, "SELECT COUNT(*) AS n FROM reminders WHERE outcome IS NOT NULL")).toBe(0);
	});

	it("fires a reminder that came due before the replacement, and Captain reads it, with no Captain Turn in between", async () => {
		const { host, clock, adapter } = await setup();
		expect(count(host, "SELECT COUNT(*) AS n FROM reminders")).toBe(1);
		clock.advance(700_000);
		await applySettings(host);
		const deadline = Date.now() + 10_000;
		while (count(host, "SELECT COUNT(*) AS n FROM turns WHERE status='completed'") < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(host.db.sqlite.prepare("SELECT outcome FROM reminders WHERE outcome IS NOT NULL").all()).toEqual([{ outcome: "fired" }]);
		expect(count(host, "SELECT COUNT(*) AS n FROM captain_runtime_notice_deliveries")).toBe(1);
		expect(adapter.requests.some((request) => request.input.some((item) => (item.text ?? "").includes("after the settings change") && (item.text ?? "").includes("[Runtime notice, not a user message] Reminder")))).toBe(true);
	}, testTime(30_000));
});
