import { lookupWorkspaceStoragePaths } from "../../../../../config";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	startNimblingsWorkspaceServer,
	type StartedNimblingsWorkspaceServer,
} from "../../../../../server/bootstrap/start";
import type { AdapterStreamInput, ModelStreamEvent } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createDraftSessionAdmission } from "../../../../../storage/sessions/draftSessionAdmission";
import { applyQueuedCommand, startTurn } from "../../../../../storage";
import { ORDERED_INPUT_PNG } from "../../../../support/fixtures/orderedInput.support";
import { testTime } from "../../../../support/common/testTime";

const roots: string[] = [];
const hosts: StartedNimblingsWorkspaceServer[] = [];
const releases: (() => void)[] = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const release of releases.splice(0)) release();
	for (const host of hosts.splice(0)) {
		await host.close();
		await expect(
			fetch(`${host.url}/workspace`, { signal: AbortSignal.timeout(500) }),
		).rejects.toThrow();
		console.info(
			`SESSION-HISTORY-LIFECYCLE-001 closed pid=${process.pid} url=${host.url}`,
		);
	}
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
		expect(existsSync(root)).toBe(false);
		console.info(`SESSION-HISTORY-LIFECYCLE-001 removed ${root}`);
	}
});
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	releases.push(resolve);
	return { promise, resolve };
}
class ObservedAdapter extends FakeProviderAdapter {
	calls = 0;
	wait?: Promise<void>;
	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		this.calls++;
		await this.wait;
		yield* super.stream(input);
	}
}
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-workspace-host-"));
	roots.push(root);
	const workspaceRoot = join(root, "workspace");
	mkdirSync(workspaceRoot);
	const globalConfigPath = join(root, "global.json");
	writeFileSync(globalConfigPath, "{}");
	const adapter = new ObservedAdapter({ imageInput: true });
	return {
		workspaceRoot,
		globalConfigPath,
		skillUserHome: join(root, "home"),
		port: 0,
		liveProviderCalls: false,
		modelAdapters: [adapter],
		model: { provider_id: adapter.id, model_id: "offline" },
		adapter,
	};
}
async function start(input: Parameters<typeof startNimblingsWorkspaceServer>[0]) {
	const host = await startNimblingsWorkspaceServer(input);
	hosts.push(host);
	console.info(
		`SESSION-HISTORY-LIFECYCLE-001 opened pid=${process.pid} url=${host.url} workspace=${host.workspaceRoot}`,
	);
	return host;
}
function files(host: StartedNimblingsWorkspaceServer) {
	const directory = lookupWorkspaceStoragePaths(host.workspaceRoot)?.sessionsDir;
	return directory && existsSync(directory)
		? readdirSync(directory).filter((name) => name.endsWith(".sqlite"))
		: [];
}
async function request(
	host: StartedNimblingsWorkspaceServer,
	path: string,
	body?: unknown,
	method = "POST",
) {
	const response = await fetch(`${host.url}${path}`, {
		method: body === undefined ? "GET" : method,
		headers:
			body === undefined ? undefined : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(4000),
	});
	return { status: response.status, body: await response.json() };
}
function send(client = "first", text = "Build a tiny project") {
	return {
		client_command_id: client,
		payload: {
			conversation_id: "conversation_captain",
			message_text: text,
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
			},
		},
	};
}
const receipt = (client = "first") =>
	`/sessions/draft/commands/by-client/${client}?conversation_id=conversation_captain`;

describe("lazy Workspace product HTTP lifecycle", { timeout: testTime(30000) }, () => {
	it("cleans existing Explorer staging before serving requests", async () => {
		const input = fixture();
		const dir = join(input.workspaceRoot, ".nimblings/tmp/file-uploads");
		mkdirSync(dir, { recursive: true });
		const base = join(dir, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
		writeFileSync(base + ".json", "{");
		writeFileSync(base + ".part", "pending");
		await start(input);
		expect(existsSync(base + ".json")).toBe(false);
		expect(existsSync(base + ".part")).toBe(false);
	});

	it("keeps bootstrap, history, settings, Teammates, uploads and rejected input outside Session storage", async () => {
		const input = fixture();
		vi.stubEnv("NIMBLINGS_TRUSTED_HOSTS", " LOCALHOST:5174, ,127.0.0.1:5174 ");
		const host = await start({ ...input, sessionId: "draft", trustedHosts: ["localhost:5173"] });
		expect(existsSync(join(input.workspaceRoot, ".nimblings/tmp/file-uploads"))).toBe(false);
		const { port } = host.listener;
		expect(host.trustedHosts).toEqual(new Set(["localhost:5173", "localhost:5174", "127.0.0.1:5174", `127.0.0.1:${port}`, `localhost:${port}`]));
		expect(host.sessionId).toBeUndefined();
		expect(host.db).toBeUndefined();
		expect((await request(host, "/workspace")).body).toMatchObject({
			status: "ok",
			workspace_root: host.workspaceRoot,
			initial_draft_session_id: "draft",
			captain_model_selection: { status: "available", scope: "captain", model_id: "offline" },
		});
		expect((await request(host, "/sessions")).body).toEqual({
			status: "ok",
			sessions: [],
		});
		expect((await request(host, "/settings")).status).toBe(200);
		expect(
			(
				await request(host, "/workspace/teammates", {
					client_command_id: "create",
					teammate: {
						name: "Reviewer",
						description: "Reviews changes",
						prompt: "Review carefully",
					},
				})
			).body,
		).toMatchObject({ status: "completed" });
		expect((await request(host, "/workspace/teammates")).body).toMatchObject({
			status: "ok",
			teammates: [{ name: "Reviewer" }],
		});
		const upload = await fetch(`${host.url}/sessions/draft/input-images`, {
			method: "POST",
			headers: { "content-type": "image/png" },
			body: ORDERED_INPUT_PNG,
		});
		expect(upload.status).toBe(201);
		expect(
			(await request(host, "/sessions/draft/captain-turns", send("empty", " ")))
				.status,
		).toBe(400);
		expect((await request(host, "/sessions/missing")).status).toBe(404);
		const invalidTurn = send("invalid_turn");
		expect(
			(
				await request(host, "/sessions/draft/captain-turns", {
					...invalidTurn,
					payload: {
						...invalidTurn.payload,
						requested_by: {
							...invalidTurn.payload.requested_by,
							turn_id: "unknown_turn",
						},
					},
				})
			).status,
		).toBe(400);
		expect((await request(host, receipt())).body).toMatchObject({
			status: "not_found",
			snapshot_event_seq: 0,
		});
		expect(
			(
				await request(host, "/sessions/draft/commands/by-client/first/cancel", {
					conversation_id: "conversation_captain",
				})
			).body,
		).toMatchObject({ status: "cancelled" });
		expect(
			(await request(host, "/sessions/draft/captain-turns", send())).status,
		).toBe(400);
		expect(files(host)).toEqual([]);
		expect(input.adapter.calls).toBe(0);
	});

	it("returns durable acceptance while the model is still running and reads/renames history without opening runtimes", async () => {
		const input = fixture();
		const blocked = deferred();
		input.adapter.wait = blocked.promise;
		const host = await start({ ...input, sessionId: "draft" });
		const first = await request(host, "/sessions/draft/captain-turns", send());
		expect(first).toMatchObject({ status: 200, body: { status: "accepted" } });
		expect(files(host)).toEqual(["draft.sqlite"]);
		expect((await request(host, "/workspace")).body).not.toHaveProperty("initial_draft_session_id");
		await expect.poll(() => input.adapter.calls).toBe(1);
		expect(
			(await request(host, "/sessions/draft/captain-turns", send())).body,
		).toEqual(first.body);
		expect((await request(host, receipt())).body).toMatchObject({
			status: "found",
			command: { command_id: first.body.command_id },
		});
		expect((await request(host, "/sessions/draft")).status).toBe(200);
		expect(
			(
				await request(host, "/sessions/draft/rename", {
					title: "My saved project",
				})
			).body,
		).toMatchObject({ status: "ok", title: "My saved project" });
		blocked.resolve();
		await expect
			.poll(() =>
				host
					.getSessionDb("draft")
					?.sqlite.prepare("SELECT status FROM turns LIMIT 1")
					.get(),
			)
			.toMatchObject({ status: "completed" });
		await host.close();
		let opened = 0;
		const reopened = await start({
			...input,
			beforeSessionRuntimeStart() {
				opened++;
			},
		});
		expect((await request(reopened, "/sessions")).body).toMatchObject({
			sessions: [{ session_id: "draft", title: "My saved project" }],
		});
		expect((await request(reopened, receipt())).body).toMatchObject({
			status: "found",
		});
		expect(
			(
				await request(reopened, "/sessions/draft/rename", {
					title: "Renamed while closed",
				})
			).status,
		).toBe(200);
		expect(opened).toBe(0);
		expect(input.adapter.calls).toBe(1);
		expect((await request(reopened, "/sessions/draft")).status).toBe(200);
		expect(opened).toBe(1);
		expect(
			(await request(reopened, "/sessions/draft/captain-turns", send())).body,
		).toEqual(first.body);
		expect(input.adapter.calls).toBe(1);
		await reopened.close();
		const explicit = await start({ ...input, sessionId: "draft" });
		expect(
			(
				await request(explicit, "/sessions", {
					client_command_id: "old_create",
					payload: {
						session_id: "empty",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
						},
					},
				})
			).status,
		).toBe(405);
		expect(files(explicit)).toEqual(["draft.sqlite"]);
	});

	it("keeps accepted storage available for cancellation/rename while async runtime construction is gated", async () => {
		const input = fixture();
		const blocked = deferred();
		const host = await start({
			...input,
			beforeSessionRuntimeStart: () => blocked.promise,
		});
		expect(
			(await request(host, "/sessions/draft/captain-turns", send())).status,
		).toBe(200);
		expect(host.getSessionDb("draft")).toBeUndefined();
		expect(
			(
				await request(host, "/sessions/draft/rename", {
					title: "Accepted during startup",
				})
			).status,
		).toBe(200);
		expect(
			(
				await request(host, "/sessions/draft/commands/by-client/first/cancel", {
					conversation_id: "conversation_captain",
				})
			).body,
		).toMatchObject({ status: "cancelled", command_id: expect.any(String) });
		blocked.resolve();
		await expect.poll(() => !!host.getSessionDb("draft")).toBe(true);
		expect(input.adapter.calls).toBe(0);
		expect((await request(host, receipt())).body).toMatchObject({
			status: "found",
			command: { command_status: "cancelled" },
		});
		expect(files(host)).toEqual(["draft.sqlite"]);
	});
	it("does not restart background scanning after recovered model work settles during close", async () => {
		const input = fixture();
		const admission = createDraftSessionAdmission({
			project_root: input.workspaceRoot,
		});
		const accepted = admission.submit({
			session_id: "recovered",
			request: {
				command_type: "captain.send_message",
				client_command_id: "recover_first",
				conversation_id: "conversation_captain",
				input: { text: "Continue my task" },
			},
			content: { parts: [{ type: "text", text: "Continue my task" }] },
		});
		if (!accepted.db || accepted.result.kind !== "accepted")
			throw new Error("Expected accepted recovery fixture");
		const applied = applyQueuedCommand(
			accepted.db,
			accepted.result.command.command_id,
		);
		if (!applied.applied_turn_id)
			throw new Error("Expected normalized applied Turn");
		startTurn(accepted.db, applied.applied_turn_id);
		admission.dispose();
		const blocked = deferred();
		input.adapter.wait = blocked.promise;
		const host = await start({ ...input, sessionId: "recovered" });
		await expect.poll(() => input.adapter.calls).toBe(1);
		const db = host.getSessionDb("recovered");
		if (!db) throw new Error("Missing recovered runtime database");
		const reads = vi.spyOn(db.sqlite, "prepare");
		const closing = host.close();
		await expect.poll(() => host.listener.server.listening).toBe(false);
		blocked.resolve();
		await closing;
		const atClose = reads.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 1100));
		expect(reads.mock.calls.length).toBe(atClose);
		reads.mockRestore();
	});

	it("rejects cross-origin and non-JSON CSRF mutations on session endpoints", async () => {
		const host = await start(fixture());
		const url = `${host.url}/sessions/session_csrf_probe/captain-turns`;
		const body = JSON.stringify({ content: { parts: [{ type: "text", text: "hi" }] } });
		const nullOrigin = await fetch(url, {
			method: "POST",
			headers: { origin: "null", "content-type": "application/json" },
			body,
		});
		expect(nullOrigin.status).toBe(403);
		const crossSite = await fetch(url, {
			method: "POST",
			headers: { "sec-fetch-site": "cross-site", "content-type": "application/json" },
			body,
		});
		expect(crossSite.status).toBe(403);
		const plainText = await fetch(url, {
			method: "POST",
			headers: { origin: host.url, "content-type": "text/plain" },
			body,
		});
		expect(plainText.status).toBe(400);
	});
});
